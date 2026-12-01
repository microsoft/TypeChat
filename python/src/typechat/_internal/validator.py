import dataclasses
import json
from typing import Any, TypeVar as TypingTypeVar, get_args, get_origin, get_type_hints

from typing_extensions import Annotated, Generic, TypeVar

import pydantic
import pydantic_core

from typechat._internal.result import Failure, Result, Success

T = TypeVar("T", covariant=True)


def _contains_typevar(hint: Any) -> bool:
    """Return True if *hint* (or any of its type arguments) is a TypeVar."""
    if isinstance(hint, TypingTypeVar):
        return True
    return any(_contains_typevar(a) for a in get_args(hint))


def _substitute_typevars(hint: Any, mapping: dict[Any, Any]) -> Any:
    """Recursively replace TypeVars in *hint* according to *mapping*."""
    if isinstance(hint, TypingTypeVar):
        return mapping.get(hint, hint)
    if isinstance(hint, type):
        return hint
    args = get_args(hint)
    if not args:
        return hint
    new_args = tuple(_substitute_typevars(a, mapping) for a in args)
    if new_args == args:
        return hint
    origin = get_origin(hint)
    if origin is None:
        return hint
    try:
        return origin[new_args]
    except Exception:
        return hint


def _inherited_typevar_mapping(py_type: type) -> dict[Any, Any]:
    """
    Walk *py_type*'s MRO to build a mapping from each TypeVar to the concrete type
    it was bound to.  For example, given ``IntBox(Box[int])`` where ``Box`` has ``T``,
    this returns ``{T: int}``.  An unspecialised generic class (``Box`` itself) returns
    an empty dict.
    """
    result: dict[Any, Any] = {}

    def visit(current: type, current_map: dict[Any, Any]) -> None:
        for base in getattr(current, "__orig_bases__", ()):
            origin = get_origin(base)
            if origin is None or not isinstance(origin, type):
                continue
            type_params = getattr(origin, "__parameters__", ()) or getattr(origin, "__type_params__", ())
            type_args = tuple(_substitute_typevars(a, current_map) for a in get_args(base))
            if type_params and len(type_params) == len(type_args):
                new_map = dict(zip(type_params, type_args))
                result.update(new_map)
                visit(origin, new_map)

    visit(py_type, {})
    return result


def _resolve_generic_dataclass(py_type: type) -> type:
    """
    If *py_type* is a dataclass that inherits TypeVar-typed fields from a specialised
    generic base (e.g. ``IntBox(Box[int])``), return a structurally identical dataclass
    whose field annotations use the concrete types (so Pydantic enforces them).
    Returns *py_type* unchanged when no TypeVar substitution is needed or possible.
    """
    if not dataclasses.is_dataclass(py_type) or not isinstance(py_type, type):
        return py_type

    # We need include_extras=True so that Annotated wrappers survive the lookup.
    hints = get_type_hints(py_type, include_extras=True)
    if not any(_contains_typevar(h) for h in hints.values()):
        return py_type  # already concrete – no work to do

    typevar_map = _inherited_typevar_mapping(py_type)
    if not typevar_map:
        return py_type  # the class itself is still generic; can't resolve

    resolved = {name: _substitute_typevars(h, typevar_map) for name, h in hints.items()}
    if any(_contains_typevar(h) for h in resolved.values()):
        return py_type  # partial substitution only (class has its own TypeVars)

    # Build a fresh dataclass that carries the resolved annotations so Pydantic
    # can generate a correct JSON schema for it.
    fields_spec: list[Any] = []
    for f in dataclasses.fields(py_type):
        resolved_type = resolved.get(f.name, f.type)
        if f.default is not dataclasses.MISSING:
            fields_spec.append((f.name, resolved_type, f.default))
        elif f.default_factory is not dataclasses.MISSING:  # type: ignore[misc]
            fields_spec.append((f.name, resolved_type, dataclasses.field(default_factory=f.default_factory)))  # type: ignore[misc]
        else:
            fields_spec.append((f.name, resolved_type))
    return dataclasses.make_dataclass(py_type.__name__, fields_spec)


class TypeChatValidator(Generic[T]):
    """
    Validates an object against a given Python type.
    """

    _adapted_type: pydantic.TypeAdapter[T]
    _resolved_adapter: "pydantic.TypeAdapter[Any] | None"

    def __init__(self, py_type: type[T]):
        """
        Args:

            py_type: The schema type to validate against.
        """
        super().__init__()
        self._adapted_type = pydantic.TypeAdapter(py_type)
        # For dataclasses that inherit fields from a specialised generic base,
        # Pydantic's TypeAdapter uses the TypeVar-annotated schema from the base
        # class and therefore accepts any value for fields whose types are only
        # known at the concrete-subclass level.  Build a second adapter whose
        # schema has TypeVars replaced by their concrete types so that the extra
        # type constraints are enforced during validation.
        resolved = _resolve_generic_dataclass(py_type) if dataclasses.is_dataclass(py_type) else py_type
        self._resolved_adapter = pydantic.TypeAdapter(resolved) if resolved is not py_type else None

    def validate_object(self, obj: object) -> Result[T]:
        """
        Validates the given Python object according to the associated schema type.

        Returns a `Success[T]` object containing the object if validation was successful.
        Otherwise, returns a `Failure` with an error message and the rejected object in `value`.
        """
        try:
            # TODO: Switch to `validate_python` when validation modes are exposed.
            # https://github.com/pydantic/pydantic-core/issues/712
            # We'd prefer to keep `validate_object` as the core method and
            # allow translators to concern themselves with the JSON instead.
            # However, under Pydantic's `strict` mode, a `dict` isn't considered compatible
            # with a dataclass. So for now, jump back to JSON and validate the string.
            json_str = pydantic_core.to_json(obj)
            # When an inherited-generic dataclass is involved, run the resolved
            # adapter first so that field-level type constraints are enforced.
            # Its ValidationError carries the same path/message information as
            # one produced by the original adapter would, so the error output is
            # identical from the caller's perspective.
            if self._resolved_adapter is not None:
                self._resolved_adapter.validate_json(json_str, strict=True)
            typed_dict = self._adapted_type.validate_json(json_str, strict=True)
            return Success(typed_dict)
        except pydantic.ValidationError as validation_error:
            return _handle_error(validation_error, obj)


def _handle_error(validation_error: pydantic.ValidationError, value: object) -> Failure:
    error_strings: list[str] = []
    for error in validation_error.errors(include_url=False):
        error_string = ""
        loc_path = error["loc"]
        if loc_path:
            error_string += f"Validation path `{'.'.join(map(str, loc_path))}` "
        else:
            error_string += "Root validation "
        input = error["input"]
        try:
            input_text = json.dumps(input)
        except (TypeError, ValueError, RecursionError):
            # Pydantic diagnostics can carry intermediate values that are not
            # JSON-serializable (for example bytes from a BeforeValidator), and
            # deeply nested values can exhaust the encoder's recursion limit.
            # We avoid `repr()` here because user-defined `__repr__` methods can
            # raise too (for example, a dataclass with an unset `init=False`
            # field), which would mask the original validation error.
            # Validation must return a Failure, not raise while formatting it.
            input_text = f"<non-JSON {type(input).__name__}>"
        error_string += f"failed for value `{input_text}` because:\n  {error['msg']}"
        error_strings.append(error_string)

    if len(error_strings) > 1:
        failure_message = "Several possible issues may have occurred with the given data.\n\n"
    else:
        failure_message = ""
    failure_message += "\n".join(error_strings)

    return Failure(failure_message, value=value)
