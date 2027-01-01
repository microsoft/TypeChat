from __future__ import annotations

import ast
import collections.abc
from collections import ChainMap, OrderedDict
from copy import copy
import inspect
import io
import re
import sys
import tokenize
import typing
import typing_extensions
import unicodedata
from dataclasses import MISSING, Field, InitVar, dataclass
from functools import cache
from types import NoneType, UnionType
from pydantic.fields import FieldInfo
from typing_extensions import (
    Annotated,
    Any,
    Callable,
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
    ReadOnly,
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

_ANNOTATION_NAME_OPTIONS: dict[str, Any] = {}
_ANNOTATION_OPTIONS: dict[str, Any] = {}
_SIGNATURE_OPTIONS: dict[str, Any] = {}
if sys.version_info >= (3, 14):
    from annotationlib import Format  # pyright: ignore[reportMissingTypeStubs]

    # Strings suffice for names, but input values need to retain local type bindings.
    _ANNOTATION_NAME_OPTIONS["format"] = Format.STRING
    _ANNOTATION_OPTIONS["format"] = Format.FORWARDREF
    # Even inspecting a generated __init__ can evaluate the class's lazy annotations.
    _SIGNATURE_OPTIONS["annotation_format"] = Format.FORWARDREF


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
    __required_keys__: frozenset[str]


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
_ParameterSlot: TypeAlias = tuple[type, TypeVar]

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


# Names must work both in declarations in a strict module and as bare type references.
_RESERVED_TYPE_NAMES = frozenset("""
    await break case catch class const continue debugger default delete do else enum export extends
    false finally for function if implements import in instanceof interface let new null package
    private protected public return static super switch this throw true try typeof var void while with yield
    any bigint boolean infer intrinsic keyof never number object readonly string symbol undefined unique unknown
""".split())


def _is_valid_type_name(name: str) -> bool:
    if not name or name in _RESERVED_TYPE_NAMES:
        return False
    # ECMAScript uses Unicode ID_Start and ID_Continue, not Python's normalized XID rules.
    # Include Other_ID_Start/Continue and exclude the Pattern_Syntax letter U+2E2F.
    for index, char in enumerate(name):
        category = unicodedata.category(char)
        if char in "$_\u1885\u1886\u2118\u212e\u309b\u309c":
            continue
        if category in {"Lu", "Ll", "Lt", "Lm", "Lo", "Nl"} and char != "\u2e2f":
            continue
        if index and (
            category in {"Mn", "Mc", "Nd", "Pc"}
            or char in "\u00b7\u0387\u19da\u200c\u200d\u30fb\uff65"
            or "\u1369" <= char <= "\u1371"
        ):
            continue
        return False
    return True


# TypeScript gives every object these methods of `Object`, also when a type has a key with the same name.
_OBJECT_METHODS: frozenset[str] = frozenset(
    [
        "constructor",
        "hasOwnProperty",
        "isPrototypeOf",
        "propertyIsEnumerable",
        "toLocaleString",
        "toString",
        "valueOf",
    ]
)


def _extract_declared_fields(py_type: type) -> dict[str, str] | None:
    """Map directly declared fields to their inline comments, or return None if source is unavailable."""
    try:
        source_lines, _ = inspect.getsourcelines(py_type)
    except (OSError, TypeError):
        return None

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
    fields: dict[str, str] = {}
    for stmt in statements[0].body:
        if (
            isinstance(stmt, ast.AnnAssign)
            and isinstance(stmt.target, ast.Name)
            and stmt.end_lineno is not None
            and stmt.end_col_offset is not None
        ):
            fields[stmt.target.id] = ""
            comment = comments_by_line.get(stmt.end_lineno)
            if comment:
                # AST column offsets count UTF-8 bytes, not characters.
                trailing = lines[stmt.end_lineno - 1].encode("utf-8")[stmt.end_col_offset:].decode("utf-8")
                if trailing.lstrip(" \t;").startswith("#"):
                    fields[stmt.target.id] = comment
    return fields


def _type_parameters(py_type: type) -> tuple[TypeVar, ...]:
    return getattr(py_type, "__type_params__", ()) or getattr(py_type, "__parameters__", ())


def _interface_bases(py_type: type) -> list[type]:
    return [
        base
        for base in get_original_bases(py_type)
        if not (base is object or base in _KNOWN_SPECIAL_BASES or get_origin(base) in _KNOWN_GENERIC_SPECIAL_FORMS)
    ]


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


def _parameters_in_values(type_hint: object, known: dict[object, set[object]]) -> set[object]:
    """
    The type parameters that decide which values `type_hint` has, which leaves out those only used
    in metadata. `known` keeps the answer for each alias, so that shared aliases stay fast.
    """
    def visit(hint: object) -> set[object]:
        if isinstance(hint, TypeVar):
            return {hint}
        if is_new_type(hint):
            return visit(hint.__supertype__)
        origin, arguments = get_origin(hint), get_args(hint)
        if origin is Annotated:
            return visit(arguments[0])
        if origin is Union or origin is UnionType:
            return set[object]().union(*map(visit, arguments))
        alias = origin or hint
        if not is_type_alias_type(alias):
            return set()
        if alias not in known:
            known[alias] = set()  # A recursive alias has no values to list, whatever its arguments are.
            known[alias] = visit(alias.__value__)
        used = known[alias]
        return set[object]().union(
            *(visit(argument) for parameter, argument in zip(alias.__type_params__, arguments) if parameter in used)
        )

    return visit(type_hint)


def _string_literal_values(type_hint: object) -> tuple[str, ...] | None:
    """
    The values of a type made only of string `Literal`s, looking through annotations, unions,
    aliases, and `NewType`s. This is `None` for any other type.
    """
    # The values of an alias depend only on the values of its arguments. Looking each combination
    # up once keeps shared aliases fast, and ends recursive ones even when their arguments keep growing.
    known: dict[object, tuple[str, ...] | None] = {}
    known_parameters: dict[object, set[object]] = {}

    def visit(hint: object, parameters: dict[object, tuple[str, ...] | None]) -> tuple[str, ...] | None:
        if isinstance(hint, TypeVar):
            return parameters.get(hint)
        if is_new_type(hint):
            return visit(hint.__supertype__, parameters)
        origin, arguments = get_origin(hint), get_args(hint)
        if origin is Annotated:
            return visit(arguments[0], parameters)
        if origin is Union or origin is UnionType:
            merged: dict[str, None] = {}
            for member in arguments:
                values = visit(member, parameters)
                if values is None:
                    return None
                merged.update(dict.fromkeys(values))
            return tuple(merged)
        if origin is Literal:
            return arguments if all(isinstance(value, str) for value in arguments) else None
        alias = origin or hint
        if not is_type_alias_type(alias):
            return None
        # Python evaluates the default of a type parameter on first use, which can fail for a name that is
        # only imported for type checking. So leave the defaults alone that don't change the values.
        used = _parameters_in_values(alias.__value__, known_parameters) if alias.__type_params__ else set[object]()
        defaults: dict[object, object] = {}
        for parameter in reversed(alias.__type_params__[len(arguments):]):
            if parameter in used:
                defaults[parameter] = getattr(parameter, "__default__", None)
                used |= _parameters_in_values(defaults[parameter], known_parameters)
        bound: dict[object, tuple[str, ...] | None] = {
            parameter: visit(argument, parameters) if parameter in used else None
            for parameter, argument in zip(alias.__type_params__, arguments)
        }
        application = (alias, tuple(bound.values()))
        if application not in known:
            known[application] = None  # What a recursive use of the alias finds, also in a default.
            for parameter in alias.__type_params__[len(arguments):]:
                bound[parameter] = visit(defaults.get(parameter), bound)
            known[application] = visit(alias.__value__, bound)
        return known[application]

    return visit(type_hint, {})


def _can_refer_to_aliases(type_hint: object, type_parameter_names: set[str]) -> bool:
    """
    Whether TypeScript can use the names in `type_hint` inside a declaration with these type parameters.

    A type parameter hides an alias with the same name, and a generic alias needs its type arguments.
    The same goes for the definitions of the aliases, which have type parameters of their own.
    """
    pending: list[tuple[object, set[str]]] = [(type_hint, type_parameter_names)]
    seen: set[object] = set()
    while pending:
        hint, names = pending.pop()
        if is_new_type(hint):
            pending.append((hint.__supertype__, names))
            continue
        origin, arguments = get_origin(hint), get_args(hint)
        if origin is Literal:
            continue
        if origin is Annotated:
            arguments = arguments[:1]
        pending.extend((argument, names) for argument in arguments)
        target = origin or hint
        # On Python 3.14, `Union` is a class too.
        if origin is Union or origin is UnionType or not is_python_type_or_alias(target):
            continue
        if target.__name__ in names or len(arguments) < len(_type_parameters(cast(type, target))):
            return False
        if is_type_alias_type(target) and target not in seen:
            seen.add(target)
            pending.append((target.__value__, {parameter.__name__ for parameter in target.__type_params__}))
    return True


def _mentions_self(type_hint: object) -> bool:
    if is_new_type(type_hint):
        return _mentions_self(type_hint.__supertype__)
    return type_hint is Self or any(_mentions_self(argument) for argument in get_args(type_hint))


def _item_type(type_hint: Any) -> Any:
    """The type of a `TypedDict` item, without `Required`, `NotRequired`, `ReadOnly`, or annotations."""
    while get_origin(type_hint) in (Annotated, Required, NotRequired, ReadOnly):
        type_hint = get_args(type_hint)[0]
    return type_hint


def _bind_type_arguments(origin: type, type_args: tuple[object, ...]) -> dict[object, object]:
    type_params = _type_parameters(origin)
    return dict(zip(type_params, type_args)) if len(type_params) == len(type_args) else {}


def _inherited_type_arguments(py_type: Any) -> dict[type, dict[object, object]]:
    """
    Map each base class of `py_type`, and the class itself, to the type arguments it has there.

    For `class IntBox(Box[int])` where `Box` is generic in `T`, this is `{IntBox: {}, Box: {T: int}}`.
    """
    cls: type = get_origin(py_type) or py_type
    result: dict[type, dict[object, object]] = {cls: _bind_type_arguments(cls, get_args(py_type))}

    def visit(current: type, current_type_arguments: dict[object, object]) -> None:
        for base in get_original_bases(current):
            origin = get_origin(base) or base
            if not isinstance(origin, type) or origin is Generic or origin in result:
                continue
            type_args = tuple(_substitute_type_arguments(arg, current_type_arguments) for arg in get_args(base))
            type_arguments = _bind_type_arguments(origin, type_args)
            result[origin] = type_arguments
            visit(origin, type_arguments)

    visit(cls, result[cls])
    return result


def _declared_names(py_type: type) -> collections.abc.KeysView[str]:
    return inspect.get_annotations(py_type, **_ANNOTATION_NAME_OPTIONS).keys()


def _field_owners(py_type: type, only_inherits: Callable[[type, str], bool]) -> dict[str, tuple[type, bool]]:
    """
    Map each dataclass field of `py_type` to the class that declares it, and whether
    that class is also the first one in the MRO to annotate the name.

    With multiple inheritance the two can differ: `@dataclass` takes every field of
    the first base, including the ones that base only inherits, while the merged
    annotations follow the MRO. A base's fields are inherited as the same objects,
    so the class that declares the winning field is the one that annotates the name
    and holds that object in its own field table. A subclass that is not decorated
    reaches the table of its base through attribute lookup, but creates no field.

    The names `py_type` annotates itself always belong to it, decorated or not: they
    are the input types the author wrote for that class. The exception is a name that
    `only_inherits` picks out, which is not an input type but a ClassVar without effect.
    """
    declared: list[tuple[type, collections.abc.KeysView[str]]] = []
    for base in py_type.__mro__:
        try:
            declared.append((base, _declared_names(base)))
        except Exception:
            continue
    result: dict[str, tuple[type, bool]] = {}
    for attr_name, field in _dataclass_fields(py_type).items():
        first: type | None = None
        owner: type | None = None
        for base, annotations in declared:
            if attr_name not in annotations:
                continue
            if first is None:
                first = base
            creates_field = vars(base).get("__dataclass_fields__", {}).get(attr_name) is field
            if creates_field or (base is py_type and not only_inherits(py_type, attr_name)):
                owner = base
                break
        owner = owner or first or py_type
        result[attr_name] = (owner, owner is (first or py_type))
    return result


def _is_class_var(type_hint: object) -> bool:
    """Whether Pydantic takes `type_hint` for a ClassVar. Unlike `@dataclass`, it also looks inside `Annotated`."""
    while get_origin(type_hint) is Annotated:
        type_hint = get_args(type_hint)[0]
    return type_hint is ClassVar or get_origin(type_hint) is ClassVar


def _is_computed(field: Field[Any]) -> bool:
    return not field.init and field.default is MISSING and field.default_factory is MISSING


def _has_default(field: Field[Any], type_hint: Any) -> bool:
    """
    Whether validation accepts an object without this field.

    Pydantic's `Field(description=...)` is stored as the field's default, whether or not it
    provides one, and is combined with any `Field` inside `Annotated`, so let Pydantic decide.
    """
    if not isinstance(field.default, FieldInfo):
        return field.default is not MISSING or field.default_factory is not MISSING
    # Validation never asks for a ClassVar.
    if field.default.init_var or not field.default.is_required() or _is_class_var(type_hint):
        return True
    # Older Pydantic versions add the metadata of `type_hint` to the object they are given, so give them a copy.
    assigned = copy(field.default)
    assigned.metadata = list(assigned.metadata)
    info = FieldInfo.from_annotated_attribute(type_hint, assigned)
    # Pydantic 2.5 has no `FieldInfo.init`.
    return getattr(info, "init", None) is False or not info.is_required()


def _dataclass_fields(py_type: type) -> dict[str, Field[Any]]:
    return getattr(py_type, "__dataclass_fields__", {})


def _input_type_hints(py_type: type) -> dict[str, Any]:
    if not any(_is_computed(field) for base in py_type.__mro__ for field in _dataclass_fields(base).values()):
        return get_type_hints(py_type, include_extras=True)

    # get_type_hints(cls) evaluates every annotation in the MRO, even overridden
    # ones. Resolve only the input annotations in each declaring class's scope.
    hints: dict[str, Any] = {}
    for owner in reversed(py_type.__mro__):
        fields = _dataclass_fields(owner)
        if not fields:
            continue
        # An undecorated subclass inherits Field.type even when it overrides the annotation.
        annotations = {
            name: hint for name, hint in inspect.get_annotations(owner, **_ANNOTATION_OPTIONS).items()
            if name in fields and not _is_computed(fields[name])
        }
        if not annotations:
            continue
        # A class (not a function) preserves class-only forms such as ClassVar.
        inputs = type("_Inputs", (), {"__annotations__": annotations})
        module = sys.modules.get(owner.__module__)
        # Match get_type_hints' module-before-class lookup, also making local
        # generic parameters visible on Python versions before PEP 695.
        scope = dict(vars(module)) if module is not None else {}
        scope[owner.__name__] = owner
        scope.update((param.__name__, param) for param in _type_parameters(owner))
        hints.update(get_type_hints(inputs, globalns=dict(vars(owner)), localns=scope, include_extras=True))
    return hints


def _validated_annotation(
    cls: type, attr_name: str, declared_names: Callable[[type], collections.abc.KeysView[str]], unresolved: Any = Any
) -> Any:
    """
    The annotation that validation uses for a field. Pydantic takes the one that the field was created
    with, and evaluates it in the first class that annotates the name. A quoted alias can mean something
    else there. Where it means a ClassVar, Pydantic falls back to the next class that annotates the name.
    If it has a name that does not exist there, this is `unresolved`.
    """
    field_type: object = _dataclass_fields(cls)[attr_name].type
    scopes = [base for base in cls.__mro__ if hasattr(base, "__dataclass_fields__") and attr_name in declared_names(base)]
    annotation = unresolved
    for scope in scopes or [cls]:
        try:
            annotation = _resolve_field_type(scope, field_type)
        except NameError:
            return unresolved
        if not _is_class_var(annotation):
            break
    return annotation


def _base_interface_properties(
    base_type_hints: list[tuple[type, dict[str, Any]]],
    attr_name: str,
    is_class_variable: Callable[[type, str], bool],
) -> list[tuple[bool, bool]]:
    """
    For each base whose interface has a property named `attr_name`: whether that
    property is required, and whether it comes from an `InitVar`.

    `base_type_hints` pairs each base with its resolved type hints, so that
    they are resolved once per class and not once per field.
    """
    result: list[tuple[bool, bool]] = []
    for base, type_hints in base_type_hints:
        base_field = _dataclass_fields(base).get(attr_name)
        if base_field is None or _is_computed(base_field):
            continue
        base_hint = type_hints.get(attr_name)
        # A ClassVar is not a property of the base interface at all.
        if base_hint is ClassVar or get_origin(base_hint) is ClassVar:
            continue
        # A required Pydantic `Field(...)` counts as a default here, so that it is projected away, not an error.
        has_default = not(base_field.default is MISSING and base_field.default_factory is MISSING)
        is_init_var = base_hint is InitVar or isinstance(base_hint, InitVar)
        result.append((not has_default and not is_class_variable(base, attr_name), is_init_var))
    return result


def _resolve_field_type(owner: type, field_type: object) -> Any:
    """
    Resolve a quoted `field_type` with the names that `owner` can see. This is also for quoted
    types inside `InitVar[...]`, which `get_type_hints` does not look into.
    """
    # A class (not a function) preserves class-only forms such as ClassVar.
    holder = type("_Holder", (), {"__annotations__": {"value": field_type}})
    module = sys.modules.get(owner.__module__)
    type_params = {type_param.__name__: type_param for type_param in _type_parameters(owner)}
    # A class defined inside a function is not in its module's namespace,
    # and neither are its type parameters, so make both visible by name.
    # Layered and not merged: copying `vars(owner)` for each field is quadratic in the number of fields.
    class_names = cast(Any, ChainMap(cast(Any, vars(owner)), {owner.__name__: owner}, type_params))

    def resolve(global_names: dict[str, Any], local_names: Any) -> Any:
        return get_type_hints(holder, globalns=global_names, localns=local_names, include_extras=True)["value"]

    module_names = dict(vars(module)) if module is not None else {}
    if isinstance(field_type, str):
        # Python 3.14 does copy them, so first try with only the names in the string.
        used: list[str] = re.findall(r"\w+", field_type)
        try:
            return resolve(
                {name: module_names[name] for name in used if name in module_names},
                {name: class_names[name] for name in used if name in class_names},
            )
        except NameError:
            pass  # An alias can hold a quoted name too.
    return resolve(module_names, class_names)


def _flattened_union_members(type_node: TypeNode) -> list[TypeNode]:
    if isinstance(type_node, UnionTypeNode):
        return [nested for member in type_node.types for nested in _flattened_union_members(member)]
    return [type_node]


def _order_independent_type_text(type_node: TypeNode) -> str:
    """Render `type_node` with flat, sorted unions, so `A | B` and `B | A` render alike."""
    if isinstance(type_node, UnionTypeNode):
        return " | ".join(sorted({_order_independent_type_text(member) for member in _flattened_union_members(type_node)}))
    if isinstance(type_node, ArrayTypeNode):
        return f"globalThis.Array<{_order_independent_type_text(type_node.element_type)}>"
    if isinstance(type_node, TupleTypeNode):
        return f"[{', '.join(_order_independent_type_text(element) for element in type_node.element_types)}]"
    if isinstance(type_node, TypeReferenceNode) and type_node.type_arguments:
        type_arguments = ", ".join(_order_independent_type_text(argument) for argument in type_node.type_arguments)
        return f"{ts_type_to_str(TypeReferenceNode(type_node.name))}<{type_arguments}>"
    return ts_type_to_str(type_node)


def _substitute_type_nodes(type_node: TypeNode, arguments: dict[str, TypeNode]) -> TypeNode:
    """Apply the type arguments of a TypeScript interface or alias to its declared type."""
    match type_node:
        case TypeReferenceNode(IdentifierNode(name), None):
            return arguments.get(name, type_node)
        case TypeReferenceNode(name, [*nodes]):
            return TypeReferenceNode(name, [_substitute_type_nodes(node, arguments) for node in nodes])
        case UnionTypeNode(nodes):
            return UnionTypeNode([_substitute_type_nodes(node, arguments) for node in nodes])
        case TupleTypeNode(nodes):
            return TupleTypeNode([_substitute_type_nodes(node, arguments) for node in nodes])
        case ArrayTypeNode(element_type):
            element_type = _substitute_type_nodes(element_type, arguments)
            if isinstance(element_type, UnionTypeNode):
                return TypeReferenceNode(IdentifierNode("globalThis.Array"), [element_type])
            return ArrayTypeNode(element_type)
        case _:
            return type_node


def _record_arguments(type_node: TypeNode) -> list[TypeNode] | None:
    """The key and value types of `Record<K, V>` or `globalThis.Partial<Record<K, V>>`."""
    match type_node:
        case TypeReferenceNode(IdentifierNode("globalThis.Partial"), [record]):
            return _record_arguments(record)
        case TypeReferenceNode(IdentifierNode("globalThis.Record"), [key, value]):
            return [key, value]
        case _:
            return None


def _array_element_type(type_node: TypeNode) -> TypeNode | None:
    """The element type of `T[]` or `Array<T>`."""
    match type_node:
        case ArrayTypeNode(element_type):
            return element_type
        case TypeReferenceNode(IdentifierNode("globalThis.Array"), [element_type]):
            return element_type
        case _:
            return None


def python_type_to_typescript_nodes(root_py_type: object) -> TypeScriptNodeTranslationResult:
    declared_types: OrderedDict[object, TopLevelDeclarationNode | None] = OrderedDict()
    undeclared_types: OrderedDict[object, object] = OrderedDict({root_py_type: root_py_type}) # just a set, really
    used_names: dict[str, type | TypeAliasType] = {}
    errors: list[str] = []
    cached_errors: set[str] = set()
    # Substituting TypeScript arguments can produce applications never seen as Python hints.
    referenced_types: dict[str, type | TypeAliasType] = {}
    omit_context: str | None = None
    # The names of the type parameters of the declaration that is being written.
    type_parameter_names: set[str] = set()
    # Keep built-ins distinct from user generics during inheritance checks. Share identifiers
    # we can shorten once all declarations are known, except where a local parameter hides them.
    builtin_names = {name: IdentifierNode(f"globalThis.{name}") for name in ("Record", "Array")}
    unspecialized_hints = cache(_input_type_hints)
    # Cached, so that a class is not read again for each of its fields.
    declared_names = cache(_declared_names)

    @cache
    def is_class_variable(cls: type, attr_name: str) -> bool:
        """Whether validation leaves out `attr_name` because the field was created with a ClassVar."""
        field_type: object = _dataclass_fields(cls)[attr_name].type
        if isinstance(field_type, str):
            field_type = _validated_annotation(cls, attr_name, declared_names)
        return _is_class_var(field_type)

    @cache
    def only_annotates_class_variable(cls: type, attr_name: str) -> bool:
        """
        Whether `cls` annotates a field that it inherits as a ClassVar. Without `@dataclass` that has
        no effect: validation still asks for the field, so the interface for `cls` still has it.
        """
        return (
            attr_name in _dataclass_fields(cls)
            and _is_class_var(unspecialized_hints(cls).get(attr_name))
            and not is_class_variable(cls, attr_name)
        )

    @cache
    def field_owners(py_type: type) -> dict[str, tuple[type, bool]]:
        return _field_owners(py_type, only_annotates_class_variable)

    def builtin_name(name: Literal["Record", "Array"]) -> IdentifierNode:
        if name in type_parameter_names:
            return IdentifierNode(f"globalThis.{name}")
        return builtin_names[name]

    @cache
    def winning_hints(py_type: type) -> dict[str, Any]:
        """
        The type hints of `py_type`, with each dataclass input typed by the class that
        declares the winning field. Other classes are only resolved when they are needed.
        """
        hints = dict(unspecialized_hints(py_type))
        for attr_name, (owner, is_first) in field_owners(py_type).items():
            if not is_first and not _is_computed(_dataclass_fields(py_type)[attr_name]):
                hint = unspecialized_hints(owner)[attr_name]
                if isinstance(_dataclass_fields(py_type)[attr_name].type, str):
                    hint = _validated_annotation(py_type, attr_name, declared_names, unresolved=hint)
                hints[attr_name] = hint
            if _is_class_var(hints.get(attr_name)):
                hints[attr_name] = ClassVar  # Without the `Annotated` that can be around it.
        return hints

    @cache
    def init_var_type(py_type: type, attr_name: str) -> Any:
        try:
            owner = field_owners(py_type).get(attr_name, (py_type, True))[0]
            return _resolve_field_type(owner, winning_hints(py_type)[attr_name].type)
        except NameError as exc:
            error = f"Cannot resolve '{exc.name}' in the InitVar annotation of '{py_type.__name__}.{attr_name}'."
            errors.append(error)
            cached_errors.add(error)
            return Any

    @cache
    def has_default(py_type: type, attr_name: str) -> bool:
        field = _dataclass_fields(py_type)[attr_name]
        if not isinstance(field.default, FieldInfo):
            return _has_default(field, None) or is_class_variable(py_type, attr_name)
        return _has_default(field, _validated_annotation(py_type, attr_name, declared_names))

    def dataclass_slots(hint: object) -> tuple[_ParameterSlot, ...]:
        origin = get_origin(hint)
        if not isinstance(origin, type) or not _dataclass_fields(origin):
            return ()
        parameters = _type_parameters(origin)
        if len(parameters) != len(get_args(hint)):
            return ()
        return tuple((origin, param) for param in parameters)

    @cache
    def parameter_uses(py_type: type) -> dict[TypeVar, list[tuple[_ParameterSlot, ...]]]:
        # In Outer[Inner[T]], T is needed only if both enclosing arguments survive.
        # Identify slots by class as well as TypeVar: classes can reuse the same T.
        uses: dict[TypeVar, list[tuple[_ParameterSlot, ...]]] = {p: [] for p in _type_parameters(py_type)}

        def include(hint: object, through: tuple[_ParameterSlot, ...] = ()) -> None:
            if isinstance(hint, TypeVar):
                if hint in uses:
                    uses[hint].append(through)
            elif getattr(hint, "__parameters__", ()):
                arguments = get_args(hint)
                if get_origin(hint) is Annotated:
                    include(arguments[0], through)
                elif slots := dataclass_slots(hint):
                    for slot, argument in zip(slots, arguments):
                        include(argument, through + (slot,))
                else:
                    for argument in arguments:
                        include(argument, through)

        # Inherited inputs use the base's surviving arguments, not its raw
        # TypeVars, which may be reordered or reused in the subclass.
        for base in _interface_bases(py_type):
            include(base)
        hints = unspecialized_hints(py_type)
        for name in _declared_names(py_type):
            hint = hints.get(name)
            if _is_class_var(hint):
                continue
            include(init_var_type(py_type, name) if isinstance(hint, InitVar) else hint)
        return uses

    @cache
    def reaches_computed_field(slot: _ParameterSlot) -> bool:
        # Search outer slots first: a projected argument can make an entire
        # nested type (and its annotations) irrelevant to the input.
        seen: set[_ParameterSlot] = set()
        pending = [slot]
        nested: list[_ParameterSlot] = []
        while pending or nested:
            current = pending.pop() if pending else nested.pop()
            if current in seen:
                continue
            seen.add(current)
            owner, param = current
            if any(_is_computed(f) for f in _dataclass_fields(owner).values()):
                return True
            for path in parameter_uses(owner)[param]:
                if path:
                    pending.append(path[0])
                    nested.extend(reversed(path[1:]))
        return False

    retained: dict[_ParameterSlot, bool] = {}

    @cache
    def input_parameters(py_type: type) -> tuple[TypeVar, ...]:
        parameters = _type_parameters(py_type)
        if not parameters or not _dataclass_fields(py_type):
            return parameters

        pending = {(py_type, param) for param in parameters if (py_type, param) not in retained}

        def required(slot: _ParameterSlot) -> bool:
            if slot in retained:
                return retained[slot]
            pending.add(slot)
            return False

        # Preserve unrelated generics and seed the fixed point with direct
        # inputs (empty paths). A forwarding cycle alone cannot seed a use.
        while pending:
            before = len(pending), len(retained)
            for slot in pending.copy():
                owner, param = slot
                if not reaches_computed_field(slot) or any(
                    all(required(dependency) for dependency in path) for path in parameter_uses(owner)[param]
                ):
                    retained[slot] = True
                    pending.remove(slot)
            if before == (len(pending), len(retained)):
                retained.update(dict.fromkeys(pending, False))
                break
        return tuple(param for param in parameters if retained[py_type, param])

    def input_arguments(py_type: object) -> tuple[Any, ...]:
        arguments = get_args(py_type)
        slots = dataclass_slots(py_type)
        if not slots:
            return arguments
        return tuple(arg for (owner, param), arg in zip(slots, arguments) if param in input_parameters(owner))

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

        if is_python_type_or_alias(py_type_to_declare):
            referenced_types[py_type_to_declare.__name__] = py_type_to_declare
            if py_type_to_declare not in declared_types:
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
        type_arguments = list(map(convert_to_type_node, input_arguments(py_type)))
        return TypeReferenceNode(IdentifierNode(name), type_arguments or None)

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
                    return TypeReferenceNode(builtin_name("Array"), [type_arg])
                return ArrayTypeNode(type_arg)

            if origin in _DICT_TYPES:
                # TODO
                # Currently, we naively assume all dicts are string-keyed
                # unless they're annotated with `int` or `float` (note: not `int | float`)
                # or with string literals.
                key_type = next(iter(get_args(py_type)), None)
                try:
                    keys = _string_literal_values(key_type)
                except NameError as exc:
                    errors.append(f"Cannot resolve '{exc.name}', which the keys of '{py_type}' depend on.")
                    return AnyTypeReferenceNode
                if keys is not None and len(get_args(py_type)) == 2 and not _can_refer_to_aliases(key_type, type_parameter_names):
                    py_type = origin[cast(Any, Literal)[keys], get_args(py_type)[1]]
                key_type_arg, value_type_arg = get_type_argument_nodes(py_type, 2, AnyTypeReferenceNode)
                if keys is not None:
                    if not _OBJECT_METHODS.isdisjoint(keys) and value_type_arg is not AnyTypeReferenceNode:
                        # An object without such a key still has the method. JSON has no functions,
                        # so allowing one here accepts no other input.
                        method = TypeReferenceNode(IdentifierNode("globalThis.Function"))
                        value_type_arg = UnionTypeNode([value_type_arg, method])
                    # A dict does not have to contain every key that its type allows.
                    # `globalThis` is needed when the schema has its own type named `Partial`.
                    record = TypeReferenceNode(builtin_name("Record"), [key_type_arg, value_type_arg])
                    return TypeReferenceNode(IdentifierNode("globalThis.Partial"), [record])
                if key_type_arg is not NumberTypeReferenceNode:
                    key_type_arg = StringTypeReferenceNode
                return TypeReferenceNode(builtin_name("Record"), [key_type_arg, value_type_arg])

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
                        return TypeReferenceNode(builtin_name("Array"), [element_type])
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

    @cache
    def interface_properties(cls: type) -> dict[str, tuple[TypeNode, bool]] | None:
        """The type of each property of the interface for `cls`, and whether it is optional."""
        result: dict[str, tuple[TypeNode, bool]] = {}
        if is_typeddict(cls):
            for name, hint in member_hints(cls).items():
                required = name in cast(TypeOfTypedDict, cls).__required_keys__
                prop = declare_property(name, hint, is_typeddict_attribute=True, optionality_default=not required)
                result[name] = (prop.type, prop.is_optional)
            return result
        if not _dataclass_fields(cls):
            return None
        hints = winning_hints(cls)
        type_arguments = _inherited_type_arguments(cls)
        for name, field in _dataclass_fields(cls).items():
            hint = None if _is_computed(field) else hints[name]
            if hint is None or hint is ClassVar or get_origin(hint) is ClassVar:
                continue
            if hint is InitVar:
                hint = Any
            elif isinstance(hint, InitVar):
                hint = init_var_type(cls, name)
            hint = _substitute_type_arguments(hint, type_arguments.get(field_owners(cls)[name][0], {}))
            optional = has_default(cls, name)
            result[name] = (convert_to_type_node(hint), optional)
        return result

    def convert_in_scope(owner: type | TypeAliasType, hint: object) -> TypeNode:
        nonlocal type_parameter_names
        parameters = input_parameters(owner) if isinstance(owner, type) else owner.__type_params__
        outer_names = type_parameter_names
        type_parameter_names = {param.__name__ for param in parameters}
        try:
            return convert_to_type_node(hint)
        finally:
            type_parameter_names = outer_names

    @cache
    def is_recursive_alias(alias: TypeAliasType) -> bool:
        """
        Whether the definition of `alias` refers to `alias` again, directly or through other aliases.

        This follows the converted types, so that it only evaluates what the schema needs anyway.
        """
        pending = [(alias, convert_in_scope(alias, alias.__value__))]
        seen: set[object] = set()
        while pending:
            owner, node = pending.pop()
            match node:
                case UnionTypeNode(nodes) | TupleTypeNode(nodes):
                    pending.extend((owner, member) for member in nodes)
                case ArrayTypeNode(element_type):
                    pending.append((owner, element_type))
                case TypeReferenceNode(IdentifierNode(name), arguments):
                    pending.extend((owner, arg) for arg in arguments or [])
                    origin = referenced_types.get(name)
                    if not is_type_alias_type(origin):
                        continue
                    # Only a bare name can be the alias's own type parameter.
                    if not arguments and any(param.__name__ == name for param in owner.__type_params__):
                        continue
                    if origin is alias:
                        return True
                    if origin not in seen:
                        seen.add(origin)
                        pending.append((origin, convert_in_scope(origin, origin.__value__)))
                case _:
                    pass
        return False

    def open_alias(node: TypeNode) -> TypeNode | None:
        """What `node` stands for if it is an alias, unless that is a recursive one whose arguments could keep growing."""
        if not isinstance(node, TypeReferenceNode) or not isinstance(node.name, IdentifierNode):
            return None
        alias = referenced_types.get(node.name.text)
        arguments = node.type_arguments
        if not is_type_alias_type(alias) or (arguments and is_recursive_alias(alias)):
            return None
        # In `type Counts<K> = Record<string, number>`, substituting K cannot recover a literal key.
        body = convert_in_scope(alias, alias.__value__)
        if not arguments:
            return body
        return _substitute_type_nodes(body, {
            param.__name__: arg for param, arg in zip(alias.__type_params__, arguments)
        })

    def unaliased_union_members(node: TypeNode) -> collections.abc.Iterator[TypeNode]:
        """Look through aliases and unions, but not into containers or recursive class fields."""
        pending = _flattened_union_members(node)
        seen: set[str] = set()
        while pending:
            member = pending.pop()
            if isinstance(member, TypeReferenceNode):
                name = ts_type_to_str(member)
                if name in seen:
                    continue
                seen.add(name)
                if (opened := open_alias(member)) is not None:
                    pending.extend(_flattened_union_members(opened))
                    continue
            yield member

    # The pairs of types that `is_assignable` has compared, and the ones it took to be true, in order.
    compared: dict[tuple[str, str], bool] = {}
    trail: list[tuple[str, str]] = []

    def is_assignable(source: TypeNode, target: TypeNode) -> bool:
        """
        Whether TypeScript certainly accepts a `source` where it expects a `target`.
        A class with different type arguments is compared by those arguments.

        A pair counts as true while it is being compared, since recursive types meet it again.
        If it turns out false, what was found true meanwhile may rest on it, and is forgotten.
        """
        pair = (_order_independent_type_text(source), _order_independent_type_text(target))
        if pair[0] == pair[1] or pair[0] == "never":
            return True
        if pair not in compared:
            compared[pair] = True
            start = len(trail)
            trail.append(pair)
            if not compare_types(source, target):
                for assumed in trail[start:]:
                    del compared[assumed]
                del trail[start:]
                compared[pair] = False
        return compared[pair]

    def compare_types(source: TypeNode, target: TypeNode) -> bool:
        """The rules of `is_assignable`, for two types that are not trivially alike."""
        # A union containing `any` is `any`, which satisfies every target except `never`.
        if AnyTypeReferenceNode in unaliased_union_members(source):
            return any(member != NeverTypeReferenceNode for member in unaliased_union_members(target))
        if AnyTypeReferenceNode in unaliased_union_members(target):
            return True

        sources, targets = _flattened_union_members(source), _flattened_union_members(target)
        if len(sources) > 1:
            return all(is_assignable(member, target) for member in sources)
        if len(targets) > 1 and any(is_assignable(source, member) for member in targets):
            return True

        match sources[0], targets[0]:
            case TypeReferenceNode(), _ if (opened := open_alias(sources[0])) is not None:
                return is_assignable(opened, target)
            case _ if len(targets) > 1:
                return False
            case _, TypeReferenceNode() if (opened := open_alias(targets[0])) is not None:
                return is_assignable(source, opened)
            case LiteralTypeNode(value), _:
                kind = "string" if isinstance(value, str) else "boolean" if isinstance(value, bool) else "number"
                return targets[0] == TypeReferenceNode(IdentifierNode(kind))
            case TupleTypeNode(ones), TupleTypeNode(others):
                return len(ones) == len(others) and all(is_assignable(a, b) for a, b in zip(ones, others))
            case TypeReferenceNode(IdentifierNode("globalThis.Record"), [_, value]), TypeReferenceNode(
                IdentifierNode("globalThis.Record"), [_, other_value]
            ):
                # The keys are `string` or `number`, and TypeScript accepts either one for the other.
                return is_assignable(value, other_value)
            case (TypeReferenceNode(IdentifierNode("globalThis.Partial"), [_]), _) | (
                _, TypeReferenceNode(IdentifierNode("globalThis.Partial"), [_])
            ):
                record, other_record = _record_arguments(sources[0]), _record_arguments(targets[0])
                if record is None or other_record is None:
                    return False
                # The keys are optional, so it is enough for the two to have one in common.
                keys, other_keys = (
                    {ts_type_to_str(member) for member in unaliased_union_members(key)}
                    for key in (record[0], other_record[0])
                )
                has_common_key = bool(keys & other_keys or "string" in keys | other_keys)
                return has_common_key and is_assignable(record[1], other_record[1])
            case TypeReferenceNode(IdentifierNode(name), [*arguments]), TypeReferenceNode(
                IdentifierNode(other_name), [*other_arguments]
            ) if name == other_name and isinstance(referenced_types.get(name), type):
                # An interface only uses its type parameters in properties, which can be narrowed.
                # Different classes can share a name and not the number of parameters.
                return len(arguments) == len(other_arguments) and all(
                    is_assignable(a, b) for a, b in zip(arguments, other_arguments)
                )
            case TypeReferenceNode(IdentifierNode(name), None), TypeReferenceNode(IdentifierNode(other_name), None):
                cls, other_cls = referenced_types.get(name), referenced_types.get(other_name)
                if not isinstance(cls, type) or not isinstance(other_cls, type):
                    return False
                properties, other_properties = interface_properties(cls), interface_properties(other_cls)
                if properties is None or other_properties is None:
                    return False
                # TypeScript refuses a type that shares nothing with one whose properties are all optional.
                if other_properties and not properties.keys() & other_properties.keys():
                    return False
                for name, (other_type, other_optional) in other_properties.items():
                    if name not in properties:
                        if not other_optional:
                            return False
                        continue
                    type_node, optional = properties[name]
                    if (optional and not other_optional) or not is_assignable(type_node, other_type):
                        return False
                return True
            case _:
                other_element = _array_element_type(targets[0])
                if other_element is None:
                    return False
                if isinstance(sources[0], TupleTypeNode):
                    return all(is_assignable(element, other_element) for element in sources[0].element_types)
                element = _array_element_type(sources[0])
                return element is not None and is_assignable(element, other_element)

    @cache
    def distinct_parameter(name: str) -> object:
        # No class can have this name, and types are compared by their names.
        return cast(Any, TypeVar)(f"type parameter {name}")

    def satisfies(py_type: type, name: str, declared_type: object, base: type, base_type: object) -> bool:
        """
        Whether the property `name` of `py_type`, declared with `declared_type`, can override the one
        of `base`, which has `base_type`. The interface for a generic class can be wider than that,
        since a dictionary key that is a type parameter is a `string` there. This does not report
        their errors twice. An error behind a cached result is kept, since declaring the property will
        not report it again.
        """
        parameters: dict[object, object] = {p: distinct_parameter(p.__name__) for p in _type_parameters(py_type)}
        error_count = len(errors)
        declared = convert_to_type_node(_substitute_type_arguments(declared_type, parameters))
        result = is_assignable(declared, convert_to_type_node(_substitute_type_arguments(base_type, parameters)))
        origin = get_origin(base) or base
        # A TypedDict can also inherit what a generic class writes, while a dataclass declares its fields again.
        if result and (origin is not base or is_typeddict(origin)):
            type_arguments = {
                param: _substitute_type_arguments(arg, parameters)
                for param, arg in _bind_type_arguments(origin, get_args(base)).items()
            }
            result = is_assignable(declared, written_type(origin, name, type_arguments))
        errors[error_count:] = [error for error in errors[error_count:] if error in cached_errors]
        return result

    def declare_property(name: str, py_annotation: type | TypeAliasType, is_typeddict_attribute: bool, optionality_default: bool, fallback_comment: str = ""):
        """
        Declare a property for a given type.
        If 'optionality_default' is
        """
        current_annotation: object = py_annotation
        origin: object
        optional: bool | None = None
        read_only = False
        comment: str | None = None
        while origin := get_origin(current_annotation):
            if origin is Annotated:
                current_annotation = cast(Annotatedish, current_annotation)

                # The outermost comment wins, but keep walking so an inner `Required` still counts.
                if comment is None:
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
            elif origin is ReadOnly:
                if not is_typeddict_attribute:
                    errors.append(f"{origin} cannot be used outside of TypedDicts.")
                if read_only:
                    errors.append(f"{origin} cannot be used within another {origin} annotation.")
                read_only = True

                current_annotation = get_args(current_annotation)[0]
            else:
                break

        if optional is None:
            optional = optionality_default

        type_annotation = convert_to_type_node(skip_annotations(current_annotation))
        return PropertyDeclarationNode(name, optional, comment if comment is not None else fallback_comment, type_annotation)

    def reserve_name(val: type | TypeAliasType):
        type_name = val.__name__
        if not _is_valid_type_name(type_name):
            errors.append(f"Invalid TypeScript type name {type_name!r}.")
        if type_name in used_names:
            errors.append(f"Cannot create a schema using two types with the same name. {type_name} conflicts between {val} and {used_names[type_name]}")
        else:
            used_names[type_name] = val

    @cache
    def fields_in_source(cls: type) -> dict[str, str] | None:
        try:
            return _extract_declared_fields(cls)
        except (SyntaxError, tokenize.TokenError, ValueError) as exc:
            errors.append(f"Cannot extract inline field comments for {cls.__name__}: {exc}")
            return None

    def redeclares_item(cls: type, name: str, hint: object) -> bool:
        fields = fields_in_source(cls)
        if fields is not None:
            return name in fields

        # Without source, inheriting and redeclaring ReadOnly[T] can look identical.
        # Follow the validator's binding only when the child binds every type variable.
        params: tuple[object, ...] = getattr(hint, "__parameters__", ())
        return bool(params) and get_origin(skip_annotations(hint)) is ReadOnly and all(
            param in getattr(cls, "__parameters__", ()) for param in params
        )

    @cache
    def typed_dict_items(cls: type) -> dict[str, Any]:
        # TypedDict flattens unspecialized annotations from left to right. Compare
        # those to detect redeclarations, but specialize each path before merging
        # so two bases can bind a shared ancestor's type variables differently.
        inherited: dict[str, Any] = {}
        items: dict[str, Any] = {}
        for base in get_original_bases(cls):
            origin = get_origin(base) or base
            if is_typeddict(origin):
                inherited.update(unspecialized_hints(origin))
                items.update(member_hints(base))
        for name, hint in unspecialized_hints(cls).items():
            if name not in inherited or not hints_match(inherited[name], hint) or redeclares_item(cls, name, hint):
                items[name] = hint
        return items

    def bases_with_item(cls: type, name: str) -> list[tuple[type, dict[object, object]]]:
        """The `TypedDict` bases of `cls` that have the key `name`, each with its type arguments."""
        origins = [(get_origin(base) or base, get_args(base)) for base in _interface_bases(cls)]
        return [
            (origin, _bind_type_arguments(origin, arguments))
            for origin, arguments in origins
            if name in typed_dict_items(origin)
        ]

    @cache
    def leaves_item_to_bases(cls: type, name: str) -> bool:
        """Whether the interface for the `TypedDict` `cls` can inherit the property `name` instead of declaring it."""
        bases = bases_with_item(cls, name)
        hint = typed_dict_items(cls)[name]
        required = name in cast(TypeOfTypedDict, cls).__required_keys__
        if not bases or not all(
            hints_match(_substitute_type_arguments(typed_dict_items(base)[name], type_arguments), hint)
            and required == (name in cast(TypeOfTypedDict, base).__required_keys__)
            for base, type_arguments in bases
        ):
            return False
        # The same hint can be written in two ways: a key that is a type parameter in
        # the base becomes `string` there, and TypeScript refuses bases that differ.
        if len(bases) == 1:
            return True
        error_count = len(errors)
        written = {_order_independent_type_text(written_type(base, name, arguments)) for base, arguments in bases}
        del errors[error_count:]  # They are reported where the property is declared.
        return len(written) == 1

    def written_type(cls: type, name: str, type_arguments: dict[object, object]) -> TypeNode:
        """The type of the property `name` in the interface for `cls`, declared or inherited, with these type arguments."""
        if is_typeddict(cls) and leaves_item_to_bases(cls, name):
            base, base_arguments = bases_with_item(cls, name)[0]
            node = written_type(base, name, base_arguments)
        else:
            hint = member_hints(cls)[name]
            if not is_typeddict(cls):
                owner = field_owners(cls)[name][0]
                hint = _substitute_type_arguments(hint, _inherited_type_arguments(cls).get(owner, {}))
            node = convert_in_scope(cls, _item_type(hint))
        return _substitute_type_nodes(node, {
            param.__name__: convert_to_type_node(type_arguments[param])
            for param in input_parameters(cls) if param in type_arguments
        })

    def member_hints(base: type) -> dict[str, Any]:
        cls = get_origin(base) or base
        if not is_typeddict(cls):
            return winning_hints(cls)
        items = typed_dict_items(cls)
        type_arguments = _bind_type_arguments(cls, get_args(base))
        if not type_arguments:
            return items
        return {name: _substitute_type_arguments(hint, type_arguments) for name, hint in items.items()}

    def declare_parameters(owner: type | TypeAliasType) -> list[TypeParameterDeclarationNode]:
        nonlocal type_parameter_names
        type_parameter_names = set()
        parameters = input_parameters(owner) if isinstance(owner, type) else owner.__type_params__
        result: list[TypeParameterDeclarationNode] = []
        for parameter in parameters:
            name = parameter.__name__
            if not _is_valid_type_name(name):
                errors.append(f"Invalid TypeScript type parameter name {name!r} in {owner.__name__!r}.")
            elif name in type_parameter_names:
                errors.append(f"Duplicate TypeScript type parameter name {name!r} in {owner.__name__!r}.")
            type_parameter_names.add(name)
            result.append(TypeParameterDeclarationNode(name))
        return result

    def declare_type(py_type: object):
        nonlocal omit_context
        if (is_typeddict(py_type) or is_dataclass(py_type)) and isinstance(py_type, type):
            comment = py_type.__doc__ or ""

            type_params = declare_parameters(py_type) or None
            # The merged annotations follow the MRO, but with multiple inheritance the
            # winning dataclass field can come from a class later in it.
            annotated_members = member_hints(py_type)
            raw_but_filtered_bases = _interface_bases(py_type)
            base_attributes: dict[str, list[tuple[type, object]]] = {}
            base_type_hints: list[tuple[type, dict[str, Any]]] = []
            for base in raw_but_filtered_bases:
                base_origin = get_origin(base) or base
                type_hints_of_base = member_hints(base)
                base_type_hints.append((base_origin, type_hints_of_base))
                for prop, type_hint in type_hints_of_base.items():
                    base_attributes.setdefault(prop, []).append((base_origin, type_hint))
            bases: list[TypeNode] = [convert_to_type_node(base) for base in raw_but_filtered_bases]

            inline_comments = fields_in_source(py_type) or {}

            properties: list[PropertyDeclarationNode | IndexSignatureDeclarationNode] = []
            projected_fields: dict[str, None] = {}
            projected_fields_by_base: list[dict[str, None]] = [{} for _ in raw_but_filtered_bases]
            # The properties that are left to the base interfaces, and whether they are optional.
            left_to_bases: dict[str, bool] = {}
            if is_typeddict(py_type):
                required_keys = cast(TypeOfTypedDict, py_type).__required_keys__
                for attr_name, type_hint in annotated_members.items():
                    base_items = base_attributes.get(attr_name, [])
                    required = attr_name in required_keys
                    same_type = all(hints_match(hint, type_hint) for _, hint in base_items)
                    if leaves_item_to_bases(py_type, attr_name):
                        left_to_bases[attr_name] = not required
                        continue

                    prop = declare_property(
                        attr_name, type_hint, is_typeddict_attribute=True,
                        optionality_default=not required, fallback_comment=inline_comments.get(attr_name, ""),
                    )
                    # Python permits narrowing ReadOnly[int] to bool, but TypeScript's boolean
                    # is not a number. An optional key also cannot extend a required one.
                    if (not same_type or prop.is_optional) and any(
                        get_origin(skip_annotations(hint)) is ReadOnly for _, hint in base_items
                    ):
                        projected_fields[attr_name] = None
                    # The same check as for dataclasses below, for each base that has this key.
                    for index, (raw_base, (base, base_hints)) in enumerate(zip(raw_but_filtered_bases, base_type_hints)):
                        if attr_name in base_hints and (
                            (prop.is_optional and attr_name in cast(TypeOfTypedDict, base).__required_keys__)
                            or not satisfies(
                                py_type, attr_name, _item_type(type_hint), raw_base, _item_type(base_hints[attr_name])
                            )
                        ):
                            projected_fields_by_base[index][attr_name] = None
                    properties.append(prop)
            else:
                inherited_type_arguments = _inherited_type_arguments(py_type)
                # When a dataclass is created with no explicit docstring, @dataclass will
                # generate one for us; however, we don't want these in the default output.
                cleaned_signature = str(inspect.signature(py_type, **_SIGNATURE_OPTIONS)).replace(" -> None", "")
                dataclass_doc = f"{py_type.__name__}{cleaned_signature}"
                if comment == dataclass_doc:
                    comment = ""

                try:
                    own_annotations = _declared_names(py_type)
                except Exception:
                    own_annotations = annotated_members

                owners = field_owners(py_type)
                for attr_name, field in _dataclass_fields(py_type).items():
                    owner = owners[attr_name][0]
                    base_properties = _base_interface_properties(base_type_hints, attr_name, is_class_variable)
                    if _is_computed(field):
                        if base_properties:
                            errors.append(f"'{py_type.__name__}.{attr_name}' is excluded from the constructor, but a base class accepts it, which cannot be represented.")
                        continue
                    type_hint = annotated_members[attr_name]
                    base_has_init_var = any(from_init_var for _, from_init_var in base_properties)
                    if type_hint is ClassVar or get_origin(type_hint) is ClassVar:
                        # A class variable is not a property of this interface, but the
                        # interface still inherits the one a base declares for its InitVar.
                        # For `@dataclass`, a ClassVar inside `Annotated` is a field that replaces it.
                        if (
                            base_has_init_var
                            and get_origin(unspecialized_hints(owner).get(attr_name)) is not Annotated
                            and not any(only_annotates_class_variable(base, attr_name) for base, _ in base_type_hints)
                        ):
                            errors.append(f"'{py_type.__name__}.{attr_name}' is a class variable, but a base class accepts it, which cannot be represented.")
                        # Any other field of a base is not an input anymore, so remove its property.
                        else:
                            for index, base_with_hints in enumerate(base_type_hints):
                                if _base_interface_properties([base_with_hints], attr_name, is_class_variable):
                                    projected_fields_by_base[index][attr_name] = None
                        continue
                    optional = has_default(py_type, attr_name)
                    # An InitVar is not stored on the instance, but it is a constructor
                    # argument, so the JSON object has to provide it like any other field.
                    is_init_var = type_hint is InitVar or isinstance(type_hint, InitVar)
                    redeclared = attr_name in own_annotations and not only_annotates_class_variable(py_type, attr_name)
                    bases_disagree = len({required for required, _ in base_properties}) > 1
                    for index, (base, _) in enumerate(base_type_hints):
                        base_field = _dataclass_fields(base).get(attr_name)
                        if base_field is None:
                            continue
                        # An optional property cannot extend one that a base requires through `Field(...)`.
                        if (
                            optional and (owner is py_type or not is_init_var)
                            and isinstance(base_field.default, FieldInfo)
                            and not has_default(base, attr_name)
                        ):
                            projected_fields_by_base[index][attr_name] = None
                    if base_properties and (is_init_var or base_has_init_var):
                        inheritance_error: str | None = None
                        if is_init_var and not redeclared:
                            if bases_disagree and optional:
                                inheritance_error = f"'{py_type.__name__}.{attr_name}' is required by one base class and optional in another, which cannot be represented."
                        elif optional and any(
                            # A base that only annotates the name as a ClassVar is no error: its property is projected away.
                            required and not only_annotates_class_variable(base, attr_name)
                            for base, base_hints in base_type_hints
                            for required, _ in _base_interface_properties([(base, base_hints)], attr_name, is_class_variable)
                        ):
                            inheritance_error = f"'{py_type.__name__}.{attr_name}' is optional, but a base class requires it, which cannot be represented."
                        if inheritance_error is not None:
                            errors.append(inheritance_error)
                        elif redeclared or len(base_properties) > 1 or any(
                            # An undecorated base annotates the name again, but creates no field.
                            field_owners(base).get(attr_name, (owner, True))[0] is not owner
                            for base, _ in base_type_hints
                        ):
                            # Python overrides need not be TypeScript subtypes. Project the
                            # inherited input away and declare the winning constructor type.
                            projected_fields[attr_name] = None
                    if not is_init_var and not base_has_init_var:
                        # A field this class only inherits keeps the type of the winning field.
                        # With multiple inheritance, another base can declare the name with a
                        # field of its own, whose type the winning one need not satisfy, so
                        # that base's declaration is projected away unless it does.
                        # The same goes for a field that this class declares again.
                        declared_type = _substitute_type_arguments(type_hint, inherited_type_arguments.get(owner, {}))
                        for index, (base, base_hints) in enumerate(base_type_hints):
                            base_field = _dataclass_fields(base).get(attr_name)
                            base_owner = field_owners(base).get(attr_name, (base, True))[0]
                            base_hint = base_hints.get(attr_name)
                            if (
                                base_field is None
                                or _is_computed(base_field)
                                or base_hint is ClassVar
                                or get_origin(base_hint) is ClassVar
                            ):
                                continue
                            # Two bases can inherit the same field with different type arguments.
                            base_type_arguments = _inherited_type_arguments(raw_but_filtered_bases[index])
                            base_type = _substitute_type_arguments(base_hint, base_type_arguments.get(base_owner, {}))
                            if (
                                base_field is field and base_owner is owner and hints_match(declared_type, base_type)
                                # The interface for a generic base can still write the type in another way.
                                and get_origin(raw_but_filtered_bases[index]) is None
                            ):
                                continue
                            base_optional = not(base_field.default is MISSING and base_field.default_factory is MISSING)
                            if (base_optional or not optional) and satisfies(
                                py_type, attr_name, declared_type, raw_but_filtered_bases[index], base_type
                            ):
                                continue
                            projected_fields_by_base[index][attr_name] = None
                    if is_init_var:
                        # An InitVar this class does not redeclare is left to the base interface,
                        # which already has it with the base's type arguments applied. When the
                        # bases disagree, the required one that wins is declared here as well,
                        # which satisfies the base that has it as optional.
                        if (
                            not redeclared
                            and attr_name in base_attributes
                            and attr_name not in projected_fields
                            and (optional or not bases_disagree)
                        ):
                            left_to_bases[attr_name] = optional
                            continue
                    if type_hint is InitVar:
                        type_hint = cast(Any, Any)
                    elif isinstance(type_hint, InitVar):
                        type_hint = init_var_type(py_type, attr_name)
                    # A field inherited from `Box[int]` is written in terms of `Box`'s own type
                    # parameter, which is not a type parameter of the class being declared.
                    type_hint = _substitute_type_arguments(
                        type_hint,
                        inherited_type_arguments.get(owner, {}),
                    )
                    prop = declare_property(attr_name, type_hint, is_typeddict_attribute=False, optionality_default=optional, fallback_comment=inline_comments.get(attr_name, ""))
                    properties.append(prop)

            # `Omit<Base, ...>` ties each `Self` in it to `Base`, so declare those properties again.
            if projected_fields or any(projected_fields_by_base):
                self_types: set[str] = set()
                for attr_name in [*left_to_bases, *(p.name for p in properties if isinstance(p, PropertyDeclarationNode))]:
                    type_hint = annotated_members[attr_name]
                    error_count = len(errors)
                    if isinstance(type_hint, InitVar):
                        # `Self` can be quoted inside `InitVar[...]`.
                        type_hint = _substitute_type_arguments(
                            init_var_type(py_type, attr_name),
                            _inherited_type_arguments(py_type).get(field_owners(py_type)[attr_name][0], {}),
                        )
                    if _mentions_self(type_hint):
                        self_types.add(attr_name)
                        if attr_name in left_to_bases:
                            properties.append(declare_property(
                                attr_name, type_hint, is_typeddict_attribute=is_typeddict(py_type),
                                optionality_default=left_to_bases[attr_name],
                            ))
                    del errors[error_count:]  # They are reported where the property is declared.
                for projected, (_, base_hints) in zip(projected_fields_by_base, base_type_hints):
                    if projected or projected_fields:
                        projected.update((name, None) for name in annotated_members if name in self_types and name in base_hints)

            projected_by_base = [{**projected_fields, **projected} for projected in projected_fields_by_base]
            if any(projected_by_base):
                omit_context = "TypedDict" if is_typeddict(py_type) else "dataclass"
                if any(parameter.name == "Omit" for parameter in type_params or []):
                    errors.append(
                        f"Cannot use the type parameter name 'Omit' in '{py_type.__name__}' when {omit_context} inheritance requires TypeScript's built-in Omit utility."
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
            type_params = declare_parameters(py_type)

            reserve_name(py_type)

            return TypeAliasDeclarationNode(
                py_type.__name__,
                type_params,
                f"Comment for {py_type.__name__}.",
                convert_to_type_node(py_type.__value__),
            )

        raise RuntimeError(f"Cannot declare type {py_type}.")

    def hints_match(a: object, b: object) -> bool:
        """
        Whether two type hints are the same. Hints that are hashable and hash differently are
        different without running their `__eq__`, which some metadata (like `httpx.URL`) can raise
        from. Anything else, including unhashable metadata, is compared with `==`.
        """
        if a is b:
            return True
        try:
            if hash(a) != hash(b):
                return False
        except TypeError:
            pass
        return a == b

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

    for name, identifier in builtin_names.items():
        if name not in used_names:
            identifier.text = name

    if omit_context and "Omit" in used_names:
        errors.append(
            f"Cannot use the schema type name 'Omit' when {omit_context} inheritance requires TypeScript's built-in Omit utility."
        )

    return TypeScriptNodeTranslationResult(type_declarations, errors)
