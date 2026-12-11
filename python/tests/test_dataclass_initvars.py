import asyncio
import re
from dataclasses import InitVar, dataclass, field, make_dataclass
from typing import Annotated, Any, ClassVar, Generic, TypeVar

import pytest
from pydantic import TypeAdapter
from typing_extensions import override

from typechat import (
    Failure,
    PromptSection,
    Result,
    Success,
    TypeChatJsonTranslator,
    TypeChatLanguageModel,
    TypeChatValidator,
    python_type_to_typescript_schema,
)


@dataclass
class InitVariables:
    name: str
    repeat: InitVar[int]
    separator: InitVar[Annotated[str | None, "Placed between the copies."]] = None

    def __post_init__(self, repeat: int, separator: str | None) -> None:
        self.name = (separator or "").join([self.name] * repeat)


@dataclass
class InheritedInitVariables(InitVariables):
    extra: str = "fake"


@dataclass
class BareInitVariable:
    name: str
    anything: InitVar = None  # type: ignore


@dataclass
class QuotedInitVariables:
    name: str
    repeat: InitVar["int"]
    tags: InitVar["list[Tag] | None"] = None

    def __post_init__(self, repeat: int, tags: "list[Tag] | None") -> None:
        self.name = self.name * repeat


@dataclass
class Tag:
    label: str


@dataclass
class InheritedQuotedInitVariables(QuotedInitVariables):
    extra: str = "fake"


T = TypeVar("T")


@dataclass
class GenericInitVariable(Generic[T]):
    name: str
    value: InitVar["T"]


@dataclass
class ConcreteGenericInitVariable(GenericInitVariable[int]):
    pass


@dataclass
class OptionalInitVariableOverride(InitVariables):
    repeat: InitVar[int] = 2


@dataclass
class RemovedInitVariableOverride(InitVariables):
    repeat: InitVar[int] = field(init=False)


@dataclass
class DefaultInitVariableOverride(InitVariables):
    separator: InitVar[Annotated[str | None, "Placed between the copies."]] = "-"


@dataclass
class NarrowedInitVariableOverride(InitVariables):
    separator: InitVar[str] = "-"  # type: ignore


@dataclass
class OrdinaryFieldOverride(InitVariables):
    repeat: int = 2


@dataclass
class OptionalInitVariableBase:
    value: InitVar[int] = 1


@dataclass
class RequiredInitVariableBase:
    value: InitVar[int]


@dataclass
class StringInitVariableBase:
    value: InitVar[str]


@dataclass
class StringInitVariableOverride(RequiredInitVariableBase):
    value: InitVar[str]  # type: ignore


@dataclass
class StringFieldOverride(RequiredInitVariableBase):
    value: str  # type: ignore


@dataclass
class ConflictingInitVariableTypes(RequiredInitVariableBase, StringInitVariableBase):  # type: ignore
    pass


@dataclass
class ReversedConflictingInitVariableTypes(StringInitVariableBase, RequiredInitVariableBase):  # type: ignore
    pass


@dataclass
class InheritedStringInitVariableOverride(StringInitVariableOverride):
    pass


@dataclass
class GenericInitVariableOverride(GenericInitVariable[int]):
    value: InitVar[int]


@dataclass
class GenericListInitVariableOverride(GenericInitVariable[list[T]], Generic[T]):
    value: InitVar[list[T]]


@dataclass
class ConcreteListInitVariableOverride(GenericListInitVariableOverride[str]):
    pass


@dataclass
class GenericInitVariableTypeChange(GenericInitVariable[list[T]], Generic[T]):
    value: InitVar[T]  # type: ignore


@dataclass
class OtherGenericInitVariable(Generic[T]):
    value: InitVar[T]


@dataclass
class ConflictingGenericInitVariables(GenericInitVariable[int], OtherGenericInitVariable[str]):  # type: ignore
    pass


@dataclass
class TwoInitVariables:
    first: InitVar[int]
    second: InitVar[str]


@dataclass
class ChangedInitVariables(TwoInitVariables):
    first: InitVar[str]  # type: ignore
    second: InitVar[int]  # type: ignore


@dataclass
class DisagreeingBases(OptionalInitVariableBase, RequiredInitVariableBase):
    pass


@dataclass
class RequiredBaseFirst(RequiredInitVariableBase, OptionalInitVariableBase):
    pass


@dataclass
class ExcludedInitVariableBase:
    value: InitVar[int] = field(init=False)


@dataclass
class ExcludedBaseFirst(ExcludedInitVariableBase, RequiredInitVariableBase):
    pass


@dataclass
class InitVariableToClassVariable(RequiredInitVariableBase):
    value: ClassVar[int] = 3  # type: ignore


@dataclass
class DisagreeingBasesOverride(OptionalInitVariableBase, RequiredInitVariableBase):
    value: InitVar[int] = 3


@dataclass
class ClassVariableBase:
    name: str
    value: ClassVar[int]


@dataclass
class ClassVariableToInitVariable(ClassVariableBase):
    value: InitVar[int] = 1  # type: ignore


@dataclass
class UnresolvedInitVariable:
    name: str
    value: InitVar["MissingType"]  # type: ignore


@dataclass
class NotInConstructor:
    name: str
    value: InitVar[int] = field(init=False)


@dataclass
class DefaultedNotInConstructor:
    name: str
    value: InitVar[int] = field(init=False, default=3)


def interface_body(target: type[Any]) -> str:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    start = schema.index(f"interface {target.__name__}")
    return schema[start : schema.index("}\n", start)]


def required_by_property(target: type[Any]) -> dict[str, bool]:
    """
    The properties an object of `target` has once the interfaces it extends are taken
    into account, and whether each is required. Fails if an interface makes a property
    of one of its bases optional, which TypeScript does not allow.
    """
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    properties: dict[str, bool] = {}
    for cls in reversed(target.__mro__):
        match = re.search(rf"^interface {cls.__name__}\b[^{{]*{{\n(.*?)^}}\n", schema, re.MULTILINE | re.DOTALL)
        if match is None:
            continue
        for name, optional in re.findall(r"^    (\w+)(\??):", match.group(1), re.MULTILINE):
            assert not (optional and properties.get(name)), f"{cls.__name__}.{name} loosens a required property"
            properties[name] = not optional
    return properties


class CapturingModel(TypeChatLanguageModel):
    def __init__(self) -> None:
        super().__init__()
        self.prompt: str | list[PromptSection] = ""

    @override
    async def complete(self, prompt: str | list[PromptSection]) -> Result[str]:
        self.prompt = prompt
        return Success('{"name": "ab", "repeat": 2}')


@pytest.mark.parametrize("target", [InitVariables, InheritedInitVariables, BareInitVariable])
def test_init_variables_match_constructor_arguments(target: type[Any]) -> None:
    schema = python_type_to_typescript_schema(target)
    assert not schema.errors
    emitted = set(re.findall(r"^    (\w+)\??:", schema.typescript_schema_str, re.MULTILINE))
    assert emitted == set(TypeAdapter(target).json_schema()["properties"])


def test_init_variables_use_their_wrapped_type() -> None:
    schema = python_type_to_typescript_schema(InitVariables).typescript_schema_str
    assert "    repeat: number;\n" in schema
    assert "    // Placed between the copies.\n    separator?: string | null;\n" in schema

    bare_schema = python_type_to_typescript_schema(BareInitVariable).typescript_schema_str
    assert "    anything?: any;\n" in bare_schema


@pytest.mark.parametrize("target", [QuotedInitVariables, InheritedQuotedInitVariables])
def test_quoted_init_variable_types_are_resolved(target: type[Any]) -> None:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    assert "    repeat: number;\n" in schema
    assert "    tags?: Tag[] | null;\n" in schema


def test_local_init_variable_can_refer_to_its_own_class() -> None:
    @dataclass
    class Node:
        name: str
        parent: InitVar["Node | None"] = None

    result = python_type_to_typescript_schema(Node)
    assert not result.errors
    assert "    parent?: Node | null;\n" in result.typescript_schema_str


def test_local_generic_init_variable_can_refer_to_its_type_parameter() -> None:
    T = TypeVar("T")

    @dataclass
    class Box(Generic[T]):
        name: str
        value: InitVar["T"]
        others: InitVar["list[T] | None"] = None

    result = python_type_to_typescript_schema(Box)
    assert not result.errors
    assert "interface Box<T> {\n" in result.typescript_schema_str
    assert "    value: T;\n" in result.typescript_schema_str
    assert "    others?: T[] | null;\n" in result.typescript_schema_str


def test_inherited_init_variable_is_left_to_the_base_interface() -> None:
    body = interface_body(ConcreteGenericInitVariable)
    assert body.startswith("interface ConcreteGenericInitVariable extends GenericInitVariable<number> {\n")
    assert "value" not in body
    assert "T" not in re.findall(r"\b[A-Z]\b", body)
    assert "    value: T;\n" in interface_body(GenericInitVariable)


@pytest.mark.parametrize(
    "target",
    [
        InitVariables,
        InheritedInitVariables,
        ConcreteGenericInitVariable,
        DefaultInitVariableOverride,
        NarrowedInitVariableOverride,
        NotInConstructor,
        DefaultedNotInConstructor,
    ],
)
def test_whole_schema_matches_validation(target: type[Any]) -> None:
    json_schema = TypeAdapter(target).json_schema()
    required = set(json_schema.get("required", []))
    assert required_by_property(target) == {name: name in required for name in json_schema["properties"]}


def test_init_variable_override_keeps_its_own_declaration() -> None:
    body = interface_body(DefaultInitVariableOverride)
    assert "    // Placed between the copies.\n    separator?: string | null;\n" in body
    assert "repeat" not in body

    body = interface_body(NarrowedInitVariableOverride)
    assert "    separator?: string;\n" in body
    assert "repeat" not in body


def test_init_variable_override_cannot_loosen_a_required_base_property() -> None:
    result = python_type_to_typescript_schema(OptionalInitVariableOverride)
    assert result.errors == [
        "'OptionalInitVariableOverride.repeat' is optional, but a base class requires it, which cannot be represented."
    ]


def test_init_variable_override_cannot_remove_a_base_property() -> None:
    result = python_type_to_typescript_schema(RemovedInitVariableOverride)
    assert result.errors == [
        "'RemovedInitVariableOverride.repeat' is excluded from the constructor, but a base class accepts it, which cannot be represented."
    ]


def test_ordinary_field_cannot_loosen_a_required_base_init_variable() -> None:
    result = python_type_to_typescript_schema(OrdinaryFieldOverride)
    assert result.errors == [
        "'OrdinaryFieldOverride.repeat' is optional, but a base class requires it, which cannot be represented."
    ]


@pytest.mark.parametrize(
    "target,valid,invalid,base_types,property_type",
    [
        (StringInitVariableOverride, "ok", 1, 'Omit<RequiredInitVariableBase, "value">', "string"),
        (StringFieldOverride, "ok", 1, 'Omit<RequiredInitVariableBase, "value">', "string"),
        (
            ConflictingInitVariableTypes,
            1,
            "bad",
            'Omit<RequiredInitVariableBase, "value">, Omit<StringInitVariableBase, "value">',
            "number",
        ),
        (
            ReversedConflictingInitVariableTypes,
            "ok",
            1,
            'Omit<StringInitVariableBase, "value">, Omit<RequiredInitVariableBase, "value">',
            "string",
        ),
    ],
)
def test_changed_init_variable_types_project_base_properties(
    target: type[Any], valid: object, invalid: object, base_types: str, property_type: str
) -> None:
    validator = TypeChatValidator(target)
    assert isinstance(validator.validate_object({"value": valid}), Success)
    assert isinstance(validator.validate_object({"value": invalid}), Failure)

    body = interface_body(target)
    assert body.startswith(f"interface {target.__name__} extends {base_types} {{\n")
    assert f"    value: {property_type};\n" in body


def test_changed_init_variable_projection_is_preserved_in_subclasses() -> None:
    body = interface_body(InheritedStringInitVariableOverride)
    assert body.startswith("interface InheritedStringInitVariableOverride extends StringInitVariableOverride {\n")
    assert "value" not in body
    assert isinstance(TypeChatValidator(InheritedStringInitVariableOverride).validate_object({"value": "ok"}), Success)
    schema = python_type_to_typescript_schema(InheritedStringInitVariableOverride).typescript_schema_str
    assert 'interface StringInitVariableOverride extends Omit<RequiredInitVariableBase, "value">' in schema


def test_changed_generic_init_variable_keeps_base_type_arguments() -> None:
    body = interface_body(GenericInitVariableOverride)
    assert body.startswith(
        'interface GenericInitVariableOverride extends Omit<GenericInitVariable<number>, "value"> {\n'
    )
    assert "    value: number;\n" in body
    validator = TypeChatValidator(GenericInitVariableOverride)
    assert isinstance(validator.validate_object({"name": "ab", "value": 1}), Success)
    assert isinstance(validator.validate_object({"name": "ab", "value": "bad"}), Failure)


def test_changed_generic_init_variable_is_not_substituted_twice() -> None:
    body = interface_body(GenericListInitVariableOverride)
    assert body.startswith(
        'interface GenericListInitVariableOverride<T> extends Omit<GenericInitVariable<T[]>, "value"> {\n'
    )
    assert "    value: T[];\n" in body
    body = interface_body(ConcreteListInitVariableOverride)
    assert body.startswith(
        "interface ConcreteListInitVariableOverride extends GenericListInitVariableOverride<string> {\n"
    )
    assert "value" not in body


def test_changed_generic_init_variable_projects_the_instantiated_base_type() -> None:
    body = interface_body(GenericInitVariableTypeChange)
    assert body.startswith(
        'interface GenericInitVariableTypeChange<T> extends Omit<GenericInitVariable<T[]>, "value"> {\n'
    )
    assert "    value: T;\n" in body


def test_conflicting_generic_init_variables_use_the_winning_type_arguments() -> None:
    body = interface_body(ConflictingGenericInitVariables)
    assert body.startswith(
        'interface ConflictingGenericInitVariables extends Omit<GenericInitVariable<number>, "value">, '
        + 'Omit<OtherGenericInitVariable<string>, "value"> {\n'
    )
    assert "    value: number;\n" in body


def test_multiple_changed_init_variables_share_a_base_projection() -> None:
    body = interface_body(ChangedInitVariables)
    assert body.startswith('interface ChangedInitVariables extends Omit<TwoInitVariables, "first" | "second"> {\n')
    assert "    first: string;\n" in body
    assert "    second: number;\n" in body
    validator = TypeChatValidator(ChangedInitVariables)
    assert isinstance(validator.validate_object({"first": "ok", "second": 1}), Success)
    assert isinstance(validator.validate_object({"first": 1, "second": "bad"}), Failure)


def test_changed_init_variable_reports_a_conflicting_omit_type_name() -> None:
    @dataclass
    class Omit(RequiredInitVariableBase):
        value: InitVar[str]  # type: ignore

    result = python_type_to_typescript_schema(Omit)
    assert result.errors == [
        "Cannot use the schema type name 'Omit' when dataclass inheritance requires TypeScript's built-in Omit utility."
    ]


def test_omit_type_name_is_allowed_without_a_base_projection() -> None:
    @dataclass
    class Omit:
        value: InitVar[int]

    assert not python_type_to_typescript_schema(Omit).errors


def test_changed_init_variable_reports_a_conflicting_omit_type_parameter() -> None:
    Omit = TypeVar("Omit")

    @dataclass
    class GenericOverride(GenericInitVariable[Omit], Generic[Omit]):
        value: InitVar[str]  # type: ignore

    result = python_type_to_typescript_schema(GenericOverride)
    assert result.errors == [
        "Cannot use the type parameter name 'Omit' in 'GenericOverride' when dataclass inheritance requires TypeScript's built-in Omit utility."
    ]


def test_omit_type_parameter_is_allowed_without_a_base_projection() -> None:
    Omit = TypeVar("Omit")

    @dataclass
    class GenericInput(Generic[Omit]):
        value: InitVar[Omit]

    assert not python_type_to_typescript_schema(GenericInput).errors


def test_inherited_init_variable_is_checked_against_every_base() -> None:
    result = python_type_to_typescript_schema(DisagreeingBases)
    assert result.errors == [
        "'DisagreeingBases.value' is required by one base class and optional in another, which cannot be represented."
    ]

    result = python_type_to_typescript_schema(DisagreeingBasesOverride)
    assert result.errors == [
        "'DisagreeingBasesOverride.value' is optional, but a base class requires it, which cannot be represented."
    ]


def test_required_inherited_init_variable_satisfies_an_optional_base() -> None:
    body = interface_body(RequiredBaseFirst)
    assert body.startswith(
        'interface RequiredBaseFirst extends Omit<RequiredInitVariableBase, "value">, '
        + 'Omit<OptionalInitVariableBase, "value"> {\n'
    )
    assert "    value: number;\n" in body

    json_schema = TypeAdapter(RequiredBaseFirst).json_schema()
    assert json_schema["required"] == ["value"]
    assert required_by_property(RequiredBaseFirst) == {"value": True}


def test_inherited_exclusion_cannot_remove_a_property_of_another_base() -> None:
    # The validator does not ask for `value`, but the interface would still
    # inherit it as required from the other base.
    assert isinstance(TypeChatValidator(ExcludedBaseFirst).validate_object({}), Success)
    assert "value" not in TypeAdapter(ExcludedBaseFirst).json_schema().get("required", [])

    result = python_type_to_typescript_schema(ExcludedBaseFirst)
    assert result.errors == [
        "'ExcludedBaseFirst.value' is excluded from the constructor, but a base class accepts it, which cannot be represented."
    ]


def test_class_variable_cannot_remove_a_base_init_variable() -> None:
    assert isinstance(TypeChatValidator(InitVariableToClassVariable).validate_object({}), Success)
    assert "value" not in TypeAdapter(InitVariableToClassVariable).json_schema().get("required", [])

    result = python_type_to_typescript_schema(InitVariableToClassVariable)
    assert result.errors == [
        "'InitVariableToClassVariable.value' is a class variable, but a base class accepts it, which cannot be represented."
    ]


def test_base_type_hints_are_resolved_once_per_class(monkeypatch: pytest.MonkeyPatch) -> None:
    from typechat._internal.ts_conversion import python_type_to_ts_nodes

    def count_calls(field_count: int) -> int:
        base = make_dataclass(f"Wide{field_count}", [(f"field_{index}", int) for index in range(field_count)])
        derived = make_dataclass(f"WideChild{field_count}", [("extra", int, 0)], bases=(base,))
        calls = 0
        original = python_type_to_ts_nodes.get_type_hints

        def counting_get_type_hints(*args: Any, **kwargs: Any) -> Any:
            nonlocal calls
            calls += 1
            return original(*args, **kwargs)

        monkeypatch.setattr(python_type_to_ts_nodes, "get_type_hints", counting_get_type_hints)
        try:
            result = python_type_to_ts_nodes.python_type_to_typescript_nodes(derived)
        finally:
            monkeypatch.setattr(python_type_to_ts_nodes, "get_type_hints", original)
        assert not result.errors
        return calls

    assert count_calls(50) == count_calls(5)


def test_init_variable_can_replace_a_class_variable_of_the_base() -> None:
    assert "value" not in interface_body(ClassVariableBase)
    assert "    value?: number;\n" in interface_body(ClassVariableToInitVariable)
    assert required_by_property(ClassVariableToInitVariable) == {"name": True, "value": False}


def test_unresolved_quoted_init_variable_type_is_reported() -> None:
    result = python_type_to_typescript_schema(UnresolvedInitVariable)
    assert result.errors == [
        "Cannot resolve 'MissingType' in the InitVar annotation of 'UnresolvedInitVariable.value'."
    ]
    assert "    value: any;\n" in result.typescript_schema_str


@pytest.mark.parametrize("target", [NotInConstructor, DefaultedNotInConstructor])
def test_init_variables_excluded_from_the_constructor_match_validation(target: type[Any]) -> None:
    json_schema = TypeAdapter(target).json_schema()
    body = interface_body(target)
    emitted = dict(re.findall(r"^    (\w+)(\??):", body, re.MULTILINE))
    assert set(emitted) == set(json_schema["properties"])
    assert {name for name, optional in emitted.items() if not optional} == set(json_schema["required"])


def test_init_variable_excluded_from_the_constructor_is_not_required() -> None:
    assert "value" not in interface_body(NotInConstructor)
    assert "    value?: number;\n" in interface_body(DefaultedNotInConstructor)
    assert isinstance(TypeChatValidator(NotInConstructor).validate_object({"name": "ab"}), Success)


@pytest.mark.parametrize(
    "target",
    [InitVariables, InheritedInitVariables, QuotedInitVariables, InheritedQuotedInitVariables],
)
def test_translator_accepts_init_variables(target: type[Any]) -> None:
    validator = TypeChatValidator(target)
    model = CapturingModel()
    translator = TypeChatJsonTranslator(model, validator, target)
    result = asyncio.run(translator.translate("Repeat ab twice."))
    assert isinstance(result, Success)
    assert result.value.name == "abab"
    assert "repeat: number;" in str(model.prompt)
    assert isinstance(validator.validate_object({"name": "ab"}), Failure)
