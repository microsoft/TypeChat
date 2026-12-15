from __future__ import annotations

import ast
import collections.abc
from collections import OrderedDict
import inspect
import io
import re
import sys
import tokenize
import typing
import typing_extensions
from dataclasses import MISSING, Field, InitVar, dataclass
from types import NoneType, UnionType
from typing_extensions import (
    Annotated,
    Any,
    ClassVar,
    Doc,
    Final,
    Generic,
    Literal,
    LiteralString,
    Never,
    NoReturn,
    NotRequired,
    Protocol,
    Required,
    Self,
    TypeAlias,
    TypeAliasType,    
    TypeGuard,
    TypeVar,
    Union,
    cast,
    get_args,
    get_origin,
    get_original_bases,
    get_type_hints,
    is_typeddict,
)

from typechat._internal.ts_conversion.ts_node_to_string import ts_type_to_str
from typechat._internal.ts_conversion.ts_type_nodes import (
    AnyTypeReferenceNode,
    ArrayTypeNode,
    BooleanTypeReferenceNode,
    IdentifierNode,
    IndexSignatureDeclarationNode,
    InterfaceDeclarationNode,
    LiteralTypeNode,
    NeverTypeReferenceNode,
    NullTypeReferenceNode,
    NumberTypeReferenceNode,
    PropertyDeclarationNode,
    StringTypeReferenceNode,
    ThisTypeReferenceNode,
    TopLevelDeclarationNode,
    TupleTypeNode,
    TypeAliasDeclarationNode,
    TypeNode,
    TypeParameterDeclarationNode,
    TypeReferenceNode,
    UnionTypeNode,
)

class GenericDeclarationish(Protocol):
    __parameters__: list[TypeVar]
    __type_params__: list[TypeVar] # NOTE: may not be present unless running in 3.12

class GenericAliasish(Protocol):
    __origin__: object
    __args__: tuple[object, ...]
    __name__: str


class Annotatedish(Protocol):
    # NOTE: `__origin__` here refers to `SomeType` in `Annnotated[SomeType, ...]`
    __origin__: object
    __metadata__: tuple[object, ...]

class Dataclassish(Protocol):
    __dataclass_fields__: dict[str, Field[Any]]


class NewTypeish(Protocol):
    __supertype__: object


# type[TypedDict]
# https://github.com/microsoft/pyright/pull/6505#issuecomment-1834431725
class TypeOfTypedDict(Protocol):
    __total__: bool


def is_new_type(py_type: object) -> TypeGuard[NewTypeish]:
    return isinstance(py_type, (typing.NewType, typing_extensions.NewType))


if sys.version_info >= (3, 12) and typing.TypeAliasType is not typing_extensions.TypeAliasType:
    # Sometimes typing_extensions aliases TypeAliasType,
    # sometimes it's its own declaration.
    def is_type_alias_type(py_type: object) -> TypeGuard[TypeAliasType]:
        return isinstance(py_type, typing.TypeAliasType | typing_extensions.TypeAliasType)
else:
    def is_type_alias_type(py_type: object) -> TypeGuard[TypeAliasType]:
        return isinstance(py_type, typing_extensions.TypeAliasType)


def is_generic(py_type: object) -> TypeGuard[GenericAliasish]:
    return hasattr(py_type, "__origin__") and hasattr(py_type, "__args__")

def is_dataclass(py_type: object) -> TypeGuard[Dataclassish]:
    return hasattr(py_type, "__dataclass_fields__") and isinstance(cast(Any, py_type).__dataclass_fields__, dict)

TypeReferenceTarget: TypeAlias = type | TypeAliasType | TypeVar | GenericAliasish

def is_python_type_or_alias(origin: object) -> TypeGuard[type | TypeAliasType]:
    return isinstance(origin, type) or is_type_alias_type(origin)


_KNOWN_GENERIC_SPECIAL_FORMS: frozenset[Any] = frozenset(
    [
        Required,
        NotRequired,
        ClassVar,
        Final,
        Annotated,
        Generic,
    ]
)

_KNOWN_SPECIAL_BASES: frozenset[Any] = frozenset([
    typing.TypedDict,
    typing_extensions.TypedDict,
    Protocol,

    # In older versions of Python, `__orig_bases__` will not be defined on `TypedDict`s
    # derived from the built-in `typing` module (but they will from `typing_extensions`!).
    # So `get_original_bases` will fetch `__bases__` which will map `TypedDict` to a plain `dict`.
    dict,
])


@dataclass
class TypeScriptNodeTranslationResult:
    type_declarations: list[TopLevelDeclarationNode]
    errors: list[str]


_LIST_TYPES: set[object] = {
    list,
    set,
    frozenset,
    collections.abc.Sequence,
    collections.abc.MutableSequence,
    collections.abc.Set,
    collections.abc.MutableSet,
    collections.abc.Iterable,
    collections.abc.Collection,
}


_DICT_TYPES: set[type] = {
    dict,
    collections.abc.MutableMapping,
    collections.abc.Mapping,
}


def _extract_inline_field_comments(py_type: type) -> dict[str, str]:
    """Extract comments for directly declared fields when the class source is available."""
    try:
        source_lines, _ = inspect.getsourcelines(py_type)
    except (OSError, TypeError):
        return {}

    source = "".join(source_lines)
    try:
        statements = ast.parse(source).body
    except IndentationError:
        # An outer suite accepts nested source without changing multiline string contents.
        source = "if True:\n" + source
        statements = ast.parse(source).body
        if len(statements) == 1 and isinstance(statements[0], ast.If):
            statements = statements[0].body
    if len(statements) != 1 or not isinstance(statements[0], ast.ClassDef):
        raise ValueError("Source does not contain a single class definition.")

    comments_by_line = {
        token.start[0]: token.string[1:].strip()
        for token in tokenize.generate_tokens(io.StringIO(source).readline)
        if token.type == tokenize.COMMENT and not re.match(r"#\s*type:\s*ignore\b", token.string)
    }
    lines = source.split("\n")
    comments: dict[str, str] = {}
    for stmt in statements[0].body:
        if (
            isinstance(stmt, ast.AnnAssign)
            and isinstance(stmt.target, ast.Name)
            and stmt.end_lineno is not None
            and stmt.end_col_offset is not None
        ):
            comment = comments_by_line.get(stmt.end_lineno)
            if comment:
                # AST column offsets count UTF-8 bytes, not characters.
                trailing = lines[stmt.end_lineno - 1].encode("utf-8")[stmt.end_col_offset:].decode("utf-8")
                if trailing.lstrip(" \t;").startswith("#"):
                    comments[stmt.target.id] = comment
    return comments


def _substitute_type_arguments(type_hint: Any, type_arguments: dict[object, object]) -> Any:
    """Replace the type parameters in `type_hint` that have an entry in `type_arguments`."""
    if isinstance(type_hint, TypeVar):
        return type_arguments.get(type_hint, type_hint)
    if isinstance(type_hint, type):
        return type_hint
    type_params: tuple[object, ...] = getattr(type_hint, "__parameters__", ())
    if not any(type_param in type_arguments for type_param in type_params):
        return type_hint
    return type_hint[tuple(type_arguments.get(type_param, type_param) for type_param in type_params)]


def _inherited_type_arguments(py_type: type) -> dict[type, dict[object, object]]:
    """
    Map each base class of `py_type` to the type arguments it is inherited with.

    For `class IntBox(Box[int])` where `Box` is generic in `T`, this is `{Box: {T: int}}`.
    """
    result: dict[type, dict[object, object]] = {}

    def visit(current: type, current_type_arguments: dict[object, object]) -> None:
        for base in get_original_bases(current):
            origin = get_origin(base) or base
            if not isinstance(origin, type) or origin is Generic or origin in result:
                continue
            type_params: tuple[object, ...] = getattr(origin, "__type_params__", ()) or getattr(origin, "__parameters__", ())
            type_args = [_substitute_type_arguments(type_arg, current_type_arguments) for type_arg in get_args(base)]
            type_arguments = dict(zip(type_params, type_args)) if len(type_params) == len(type_args) else {}
            result[origin] = type_arguments
            visit(origin, type_arguments)

    visit(py_type, {})
    return result


def _field_owners(py_type: type) -> dict[str, tuple[type, bool]]:
    """
    Map each dataclass field of `py_type` to the class that declares it, and whether
    that class is also the first one in the MRO to annotate the name.

    With multiple inheritance the two can differ: `@dataclass` takes every field of
    the first base, including the ones that base only inherits, while the merged
    annotations follow the MRO. A base's fields are inherited as the same objects,
    so the class that declares the winning field is the one that annotates the name
    and holds that object in its own field table. A subclass that is not decorated
    reaches the table of its base through attribute lookup, but creates no field.
    """
    declared: list[tuple[type, dict[str, Any]]] = []
    for base in py_type.__mro__:
        # `inspect.get_annotations` returns only the annotations a class declares itself,
        # and also works when they are evaluated lazily (Python 3.14).
        try:
            declared.append((base, inspect.get_annotations(base)))
        except Exception:
            continue
    result: dict[str, tuple[type, bool]] = {}
    fields: dict[str, Field[Any]] = getattr(py_type, "__dataclass_fields__", {})
    for attr_name, field in fields.items():
        first: type | None = None
        owner: type | None = None
        for base, annotations in declared:
            if attr_name not in annotations:
                continue
            if first is None:
                first = base
            if vars(base).get("__dataclass_fields__", {}).get(attr_name) is field:
                owner = base
                break
        owner = owner or first or py_type
        result[attr_name] = (owner, owner is (first or py_type))
    return result


def _winning_type_hints(py_type: type, field_owners: dict[str, tuple[type, bool]] | None = None) -> dict[str, Any]:
    """
    The type hints of `py_type`, with each dataclass field typed by the class that
    declares the winning field. Other classes are only resolved when they are needed.
    """
    type_hints = get_type_hints(py_type, include_extras=True)
    if field_owners is None:
        field_owners = _field_owners(py_type)
    type_hints_by_owner: dict[type, dict[str, Any]] = {}
    for attr_name, (owner, is_first) in field_owners.items():
        if is_first:
            continue
        if owner not in type_hints_by_owner:
            type_hints_by_owner[owner] = get_type_hints(owner, include_extras=True)
        type_hints[attr_name] = type_hints_by_owner[owner][attr_name]
    return type_hints


def _base_interface_properties(base_type_hints: list[tuple[type, dict[str, Any]]], attr_name: str) -> list[tuple[bool, bool]]:
    """
    For each base whose interface has a property named `attr_name`: whether that
    property is required, and whether it comes from an `InitVar`.

    `base_type_hints` pairs each base with its resolved type hints, so that
    they are resolved once per class and not once per field.
    """
    result: list[tuple[bool, bool]] = []
    for base, type_hints in base_type_hints:
        base_fields: dict[str, Field[Any]] = getattr(base, "__dataclass_fields__", {})
        base_field = base_fields.get(attr_name)
        if base_field is None:
            continue
        base_hint = type_hints.get(attr_name)
        # A ClassVar is not a property of the base interface at all.
        if base_hint is ClassVar or get_origin(base_hint) is ClassVar:
            continue
        has_default = not(base_field.default is MISSING and base_field.default_factory is MISSING)
        is_init_var = base_hint is InitVar or isinstance(base_hint, InitVar)
        if is_init_var and not (base_field.init or has_default):
            continue
        result.append((not has_default, is_init_var))
    return result


def _resolve_init_var_type(owner: type, init_var_type: object) -> Any:
    """Resolve quoted types inside `InitVar[...]`, which `get_type_hints` does not look into."""
    def holder() -> None: ...

    holder.__annotations__ = {"value": init_var_type}
    module = sys.modules.get(owner.__module__)
    type_params: dict[str, object] = {
        type_param.__name__: type_param
        for type_param in getattr(owner, "__type_params__", ()) or getattr(owner, "__parameters__", ())
    }
    return get_type_hints(
        holder,
        globalns=dict(vars(module)) if module is not None else {},
        # A class defined inside a function is not in its module's namespace,
        # and neither are its type parameters, so make both visible by name.
        localns={**type_params, owner.__name__: owner, **vars(owner)},
        include_extras=True,
    )["value"]


def _order_independent_type_text(type_node: TypeNode) -> str:
    """Render `type_node` with sorted union members, so `A | B` and `B | A` render alike."""
    if isinstance(type_node, UnionTypeNode):
        return " | ".join(sorted({_order_independent_type_text(member) for member in type_node.types}))
    if isinstance(type_node, ArrayTypeNode):
        return f"Array<{_order_independent_type_text(type_node.element_type)}>"
    if isinstance(type_node, TupleTypeNode):
        return f"[{', '.join(_order_independent_type_text(element) for element in type_node.element_types)}]"
    if isinstance(type_node, TypeReferenceNode) and type_node.type_arguments:
        type_arguments = ", ".join(_order_independent_type_text(argument) for argument in type_node.type_arguments)
        return f"{ts_type_to_str(TypeReferenceNode(type_node.name))}<{type_arguments}>"
    return ts_type_to_str(type_node)


def python_type_to_typescript_nodes(root_py_type: object) -> TypeScriptNodeTranslationResult:
    # TODO: handle conflicting names

    declared_types: OrderedDict[object, TopLevelDeclarationNode | None] = OrderedDict()
    undeclared_types: OrderedDict[object, object] = OrderedDict({root_py_type: root_py_type}) # just a set, really
    used_names: dict[str, type | TypeAliasType] = {}
    errors: list[str] = []
    uses_omit = False

    def skip_annotations(py_type: object) -> object:
        origin = py_type
        while (origin := get_origin(py_type)) and origin in _KNOWN_GENERIC_SPECIAL_FORMS:
            type_arguments = get_args(py_type)
            if not type_arguments:
                errors.append(f"'{origin}' has been used without any type arguments.")
                return Any
            py_type = type_arguments[0]
            continue
        return py_type

    def convert_to_type_reference_node(py_type: TypeReferenceTarget) -> TypeNode:
        py_type_to_declare = py_type

        if is_generic(py_type):
            py_type_to_declare = get_origin(py_type)

        if py_type_to_declare not in declared_types:
            if is_python_type_or_alias(py_type_to_declare):
                undeclared_types[py_type_to_declare] = py_type_to_declare
            elif not isinstance(py_type, TypeVar):
                errors.append(f"Invalid usage of '{py_type}' as a type annotation.")
                return AnyTypeReferenceNode

        if is_generic(py_type):
            return generic_alias_to_type_reference(py_type)

        return TypeReferenceNode(IdentifierNode(py_type.__name__))

    def generic_alias_to_type_reference(py_type: GenericAliasish) -> TypeReferenceNode:
        origin = get_origin(py_type)
        assert origin is not None
        name = origin.__name__
        type_arguments = list(map(convert_to_type_node, get_args(py_type)))
        return TypeReferenceNode(IdentifierNode(name), type_arguments)

    def convert_literal_type_arg_to_type_node(py_type: object) -> TypeNode:
        py_type = skip_annotations(py_type)
        match py_type:
            case str() | int() | float():  # no need to match bool, it's a subclass of int
                return LiteralTypeNode(py_type)
            case None:
                return NullTypeReferenceNode
            case _:
                errors.append(f"'{py_type}' cannot be used as a literal type.")
                return AnyTypeReferenceNode

    def convert_to_type_node(py_type: object) -> TypeNode:
        py_type = skip_annotations(py_type)

        if py_type is str or py_type is LiteralString:
            return StringTypeReferenceNode
        if py_type is int or py_type is float:
            return NumberTypeReferenceNode
        if py_type is bool:
            return BooleanTypeReferenceNode
        if py_type is Any or py_type is object:
            return AnyTypeReferenceNode
        if py_type is None or py_type is NoneType:
            return NullTypeReferenceNode
        if py_type is Never or py_type is NoReturn:
            return NeverTypeReferenceNode
        if py_type is Self:
            return ThisTypeReferenceNode

        # A NewType has the same runtime representation as its underlying type,
        # so we emit the underlying type (which may itself be a NewType).
        if is_new_type(py_type):
            return convert_to_type_node(py_type.__supertype__)

        # TODO: consider handling bare 'tuple' (and list, etc.)
        # https://docs.python.org/3/library/typing.html#annotating-tuples
        # Using plain tuple as an annotation is equivalent to using tuple[Any, ...]:

        if is_new_type(py_type):
            return convert_to_type_node(py_type.__supertype__)

        origin = get_origin(py_type)
        if origin is not None:
            if origin in _LIST_TYPES:
                (type_arg,) = get_type_argument_nodes(py_type, 1, AnyTypeReferenceNode)
                if isinstance(type_arg, UnionTypeNode):
                    return TypeReferenceNode(IdentifierNode("Array"), [type_arg])
                return ArrayTypeNode(type_arg)

            if origin in _DICT_TYPES:
                # TODO
                # Currently, we naively assume all dicts are string-keyed
                # unless they're annotated with `int` or `float` (note: not `int | float`).
                key_type_arg, value_type_arg = get_type_argument_nodes(py_type, 2, AnyTypeReferenceNode)
                if key_type_arg is not NumberTypeReferenceNode:
                    key_type_arg = StringTypeReferenceNode
                return TypeReferenceNode(IdentifierNode("Record"), [key_type_arg, value_type_arg])

            if origin is tuple:
                # Note that when the type is `tuple[()]`,
                # `type_args` will be an empty tuple.
                # Which is nice, because we don't have to special-case anything!
                type_args = get_args(py_type)

                if Ellipsis in type_args:
                    if len(type_args) != 2:
                        errors.append(
                            f"The tuple type '{py_type}' is ill-formed. Tuples with an ellipsis can only take the form 'tuple[SomeType, ...]'."
                        )
                        return ArrayTypeNode(AnyTypeReferenceNode)

                    ellipsis_index = type_args.index(Ellipsis)
                    if ellipsis_index != 1:
                        errors.append(
                            f"The tuple type '{py_type}' is ill-formed because the ellipsis (...) cannot be the first element."
                        )
                        return ArrayTypeNode(AnyTypeReferenceNode)

                    element_type = convert_to_type_node(type_args[0])
                    if isinstance(element_type, UnionTypeNode):
                        return TypeReferenceNode(IdentifierNode("Array"), [element_type])
                    return ArrayTypeNode(element_type)

                return TupleTypeNode([convert_to_type_node(py_type_arg) for py_type_arg in type_args])

            if origin is Union or origin is UnionType:
                type_node = [convert_to_type_node(py_type_arg) for py_type_arg in get_args(py_type)]
                assert len(type_node) > 1
                return UnionTypeNode(type_node)

            if origin is Literal:
                type_node = [convert_literal_type_arg_to_type_node(py_type_arg) for py_type_arg in get_args(py_type)]
                assert len(type_node) >= 1
                return UnionTypeNode(type_node)

            assert is_generic(py_type)
            return convert_to_type_reference_node(py_type)

        if is_python_type_or_alias(py_type):
            return convert_to_type_reference_node(py_type)

        if isinstance(py_type, TypeVar):
            return convert_to_type_reference_node(py_type)

        errors.append(f"'{py_type}' cannot be used as a type annotation.")
        return AnyTypeReferenceNode

    def emitted_type_text(py_type: object) -> str:
        """
        The TypeScript type of a property declared with `py_type`, with union members
        in a fixed order, and without reporting its errors twice.
        """
        error_count = len(errors)
        text = _order_independent_type_text(convert_to_type_node(py_type))
        del errors[error_count:]
        return text

    def declare_property(name: str, py_annotation: type | TypeAliasType, is_typeddict_attribute: bool, optionality_default: bool, fallback_comment: str = ""):
        """
        Declare a property for a given type.
        If 'optionality_default' is
        """
        current_annotation: object = py_annotation
        origin: object
        optional: bool | None = None
        comment: str | None = None
        while origin := get_origin(current_annotation):
            if origin is Annotated and comment is None:
                current_annotation = cast(Annotatedish, current_annotation)

                for metadata in current_annotation.__metadata__:
                    if isinstance(metadata, Doc):
                        comment = metadata.documentation
                        break
                    if isinstance(metadata, str):
                        comment = metadata
                        break

                current_annotation = current_annotation.__origin__

            elif origin is Required or origin is NotRequired:
                if not is_typeddict_attribute:
                    errors.append(f"Optionality cannot be specified with {origin} outside of TypedDicts.")

                if optional is None:
                    optional = origin is NotRequired
                else:
                    errors.append(f"{origin} cannot be used within another optionality annotation.")

                current_annotation = get_args(current_annotation)[0]
            else:
                break

        if optional is None:
            optional = optionality_default

        type_annotation = convert_to_type_node(skip_annotations(current_annotation))
        return PropertyDeclarationNode(name, optional, comment if comment is not None else fallback_comment, type_annotation)

    def reserve_name(val: type | TypeAliasType):
        type_name = val.__name__
        if type_name in used_names:
            errors.append(f"Cannot create a schema using two types with the same name. {type_name} conflicts between {val} and {used_names[type_name]}")
        else:
            used_names[type_name] = val

    def declare_type(py_type: object):
        nonlocal uses_omit
        if (is_typeddict(py_type) or is_dataclass(py_type)) and isinstance(py_type, type):
            comment = py_type.__doc__ or ""

            if hasattr(py_type, "__type_params__") and cast(GenericDeclarationish, py_type).__type_params__:
                type_params = [
                    TypeParameterDeclarationNode(type_param.__name__)
                    for type_param in cast(GenericDeclarationish, py_type).__type_params__
                ]
            elif hasattr(py_type, "__parameters__") and cast(GenericDeclarationish, py_type).__parameters__:
                type_params = [
                    TypeParameterDeclarationNode(type_param.__name__)
                    for type_param in cast(GenericDeclarationish, py_type).__parameters__
                ]
            else:
                type_params = None

            # The merged annotations follow the MRO, but with multiple inheritance the
            # winning dataclass field can come from a class later in it.
            field_owners = _field_owners(py_type)
            annotated_members = _winning_type_hints(py_type, field_owners)

            raw_but_filtered_bases: list[type] = [
                base
                for base in get_original_bases(py_type)
                if not(base is object or base in _KNOWN_SPECIAL_BASES or get_origin(base) in _KNOWN_GENERIC_SPECIAL_FORMS)
            ]
            base_attributes: OrderedDict[str, set[object]] = OrderedDict()
            base_type_hints: list[tuple[type, dict[str, Any]]] = []
            base_field_owners: list[dict[str, tuple[type, bool]]] = []
            for base in raw_but_filtered_bases:
                base_origin = get_origin(base) or base
                field_owners_of_base = _field_owners(base_origin)
                type_hints_of_base = _winning_type_hints(base_origin, field_owners_of_base)
                base_type_hints.append((base_origin, type_hints_of_base))
                base_field_owners.append(field_owners_of_base)
                for prop, type_hint in type_hints_of_base.items():
                    base_attributes.setdefault(prop, set()).add(type_hint)
            bases: list[TypeNode] = [convert_to_type_node(base) for base in raw_but_filtered_bases]

            try:
                inline_comments = _extract_inline_field_comments(py_type)
            except (SyntaxError, tokenize.TokenError, ValueError) as exc:
                errors.append(f"Cannot extract inline field comments for {py_type.__name__}: {exc}")
                inline_comments = {}

            properties: list[PropertyDeclarationNode | IndexSignatureDeclarationNode] = []
            if is_typeddict(py_type):
                for attr_name, type_hint in annotated_members.items():
                    if attribute_identical_in_all_bases(attr_name, type_hint, base_attributes):
                        continue

                    assume_optional = cast(TypeOfTypedDict, py_type).__total__ is False
                    prop = declare_property(attr_name, type_hint, is_typeddict_attribute=True, optionality_default=assume_optional, fallback_comment=inline_comments.get(attr_name, ""))
                    properties.append(prop)
            else:
                # When a dataclass is created with no explicit docstring, @dataclass will
                # generate one for us; however, we don't want these in the default output.
                cleaned_signature = str(inspect.signature(py_type)).replace(" -> None", "")
                dataclass_doc = f"{py_type.__name__}{cleaned_signature}"
                if comment == dataclass_doc:
                    comment = ""

                try:
                    own_annotations = inspect.get_annotations(py_type)
                except Exception:
                    own_annotations = annotated_members

                inherited_type_arguments = _inherited_type_arguments(py_type)
                projected_init_vars: dict[str, None] = {}
                projected_fields_by_base: list[dict[str, None]] = [{} for _ in base_type_hints]
                for attr_name, field in cast(Dataclassish, py_type).__dataclass_fields__.items():
                    owner = field_owners[attr_name][0]
                    type_hint = annotated_members[attr_name]
                    base_properties = _base_interface_properties(base_type_hints, attr_name)
                    base_has_init_var = any(from_init_var for _, from_init_var in base_properties)
                    if type_hint is ClassVar or get_origin(type_hint) is ClassVar:
                        # A class variable is not a property of this interface, but the
                        # interface still inherits the one a base declares for its InitVar.
                        if base_has_init_var:
                            errors.append(f"'{py_type.__name__}.{attr_name}' is a class variable, but a base class accepts it, which cannot be represented.")
                        continue
                    optional = not(field.default is MISSING and field.default_factory is MISSING)
                    # An InitVar is not stored on the instance, but it is a constructor
                    # argument, so the JSON object has to provide it like any other field.
                    is_init_var = type_hint is InitVar or isinstance(type_hint, InitVar)
                    # Without a default, `field(init=False)` takes an InitVar out of the constructor.
                    in_constructor = field.init or optional or not is_init_var
                    redeclared = attr_name in own_annotations
                    bases_disagree = len({required for required, _ in base_properties}) > 1
                    if base_properties and (is_init_var or base_has_init_var):
                        inheritance_error: str | None = None
                        if not in_constructor:
                            inheritance_error = f"'{py_type.__name__}.{attr_name}' is excluded from the constructor, but a base class accepts it, which cannot be represented."
                        elif is_init_var and not redeclared:
                            if bases_disagree and optional:
                                inheritance_error = f"'{py_type.__name__}.{attr_name}' is required by one base class and optional in another, which cannot be represented."
                        elif optional and any(required for required, _ in base_properties):
                            inheritance_error = f"'{py_type.__name__}.{attr_name}' is optional, but a base class requires it, which cannot be represented."
                        if inheritance_error is not None:
                            errors.append(inheritance_error)
                        elif redeclared or len(base_properties) > 1:
                            # Python overrides need not be TypeScript subtypes. Project the
                            # inherited input away and declare the winning constructor type.
                            projected_init_vars[attr_name] = None
                    if not is_init_var and owner is not py_type:
                        # A field this class only inherits keeps the type of the winning field.
                        # With multiple inheritance, another base can declare the name with a
                        # field of its own, whose type the winning one need not satisfy, so
                        # that base's declaration is projected away unless the two agree.
                        declared_type = _substitute_type_arguments(type_hint, inherited_type_arguments.get(owner, {}))
                        for index, (base, base_hints) in enumerate(base_type_hints):
                            base_field = getattr(base, "__dataclass_fields__", {}).get(attr_name)
                            base_hint = base_hints.get(attr_name)
                            if (
                                base_field is None
                                or base_field is field
                                or base_hint is ClassVar
                                or get_origin(base_hint) is ClassVar
                            ):
                                continue
                            base_owner = base_field_owners[index].get(attr_name, (base, True))[0]
                            base_type = _substitute_type_arguments(base_hint, inherited_type_arguments.get(base_owner, {}))
                            base_optional = not(base_field.default is MISSING and base_field.default_factory is MISSING)
                            # Different annotations can emit the same property, such as `int` and `float`.
                            if base_optional == optional and emitted_type_text(base_type) == emitted_type_text(declared_type):
                                continue
                            projected_fields_by_base[index][attr_name] = None
                    if is_init_var:
                        if not in_constructor:
                            continue
                        # An InitVar this class does not redeclare is left to the base interface,
                        # which already has it with the base's type arguments applied. When the
                        # bases disagree, the required one that wins is declared here as well,
                        # which satisfies the base that has it as optional.
                        if (
                            not redeclared
                            and attr_name in base_attributes
                            and attr_name not in projected_init_vars
                            and (optional or not bases_disagree)
                        ):
                            continue
                    if type_hint is InitVar:
                        type_hint = cast(Any, Any)
                    elif isinstance(type_hint, InitVar):
                        try:
                            type_hint = _resolve_init_var_type(owner, cast(Any, type_hint).type)
                        except NameError as exc:
                            errors.append(
                                f"Cannot resolve '{exc.name}' in the InitVar annotation of '{py_type.__name__}.{attr_name}'."
                            )
                            type_hint = cast(Any, Any)
                    # A field inherited from `Box[int]` is written in terms of `Box`'s own type
                    # parameter, which is not a type parameter of the class being declared.
                    type_hint = _substitute_type_arguments(
                        type_hint,
                        inherited_type_arguments.get(owner, {}),
                    )
                    prop = declare_property(attr_name, type_hint, is_typeddict_attribute=False, optionality_default=optional, fallback_comment=inline_comments.get(attr_name, ""))
                    properties.append(prop)

                projected_by_base = [
                    {**projected_init_vars, **projected_fields}
                    for projected_fields in projected_fields_by_base
                ]
                if any(projected_by_base):
                    uses_omit = True
                    if any(parameter.name == "Omit" for parameter in type_params or []):
                        errors.append(
                            f"Cannot use the type parameter name 'Omit' in '{py_type.__name__}' when dataclass inheritance requires TypeScript's built-in Omit utility."
                        )
                    bases = [
                        TypeReferenceNode(
                            IdentifierNode("Omit"),
                            [base, UnionTypeNode([LiteralTypeNode(name) for name in projected])],
                        )
                        if projected
                        else base
                        for base, projected in zip(bases, projected_by_base)
                    ]

            reserve_name(py_type)
            return InterfaceDeclarationNode(py_type.__name__, type_params, comment, bases, properties)
        if isinstance(py_type, type):
            errors.append(f"{py_type.__name__} was not a TypedDict, dataclass, or type alias, and cannot be translated.")

            reserve_name(py_type)

            return InterfaceDeclarationNode(py_type.__name__, None, "", None, [])
        if is_type_alias_type(py_type):
            type_params = [TypeParameterDeclarationNode(type_param.__name__) for type_param in py_type.__type_params__]

            reserve_name(py_type)

            return TypeAliasDeclarationNode(
                py_type.__name__,
                type_params,
                f"Comment for {py_type.__name__}.",
                convert_to_type_node(py_type.__value__),
            )

        raise RuntimeError(f"Cannot declare type {py_type}.")

    def attribute_identical_in_all_bases(attr_name: str, type_hint: object, base_attributes: dict[str, set[object]]) -> bool:
        """
        We typically want to omit attributes with type hints that are
        identical to those declared in all base types.
        """
        return attr_name in base_attributes and len(base_attributes[attr_name]) == 1 and type_hint in base_attributes[attr_name]

    def get_type_argument_nodes(py_type: object, count: int, default: TypeNode) -> list[TypeNode]:
        py_type_args = get_args(py_type)
        result: list[TypeNode] = []
        if len(py_type_args) != count:
            errors.append(f"Expected '{count}' type arguments for '{py_type}'.")
        for i in range(count):
            if i < len(py_type_args):
                type_node = convert_to_type_node(py_type_args[i])
            else:
                type_node = default
            result.append(type_node)
        return result

    while undeclared_types:
        py_type = undeclared_types.popitem()[0]
        declared_types[py_type] = None
        declared_types[py_type] = declare_type(py_type)

    type_declarations = cast(list[TopLevelDeclarationNode], list(declared_types.values()))
    assert None not in type_declarations

    if uses_omit and "Omit" in used_names:
        errors.append(
            "Cannot use the schema type name 'Omit' when dataclass inheritance requires TypeScript's built-in Omit utility."
        )

    return TypeScriptNodeTranslationResult(type_declarations, errors)
