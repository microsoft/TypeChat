from dataclasses import InitVar, dataclass
from typing import Any, Generic, TypeVar

import pytest
from pydantic import TypeAdapter, ValidationError

from typechat import python_type_to_typescript_schema

T = TypeVar("T")


@dataclass
class InitVariableBase:
    value: InitVar[int]


@dataclass
class UnchangedInitVariable(InitVariableBase):
    pass


@dataclass
class ChangedInitVariable(InitVariableBase):
    value: InitVar[str]  # type: ignore


@dataclass
class InitVariableDiamond(UnchangedInitVariable, ChangedInitVariable):
    pass


@dataclass
class InitVariableDiamondChangedFirst(ChangedInitVariable, UnchangedInitVariable):  # type: ignore
    pass


@dataclass
class ChangedToField(InitVariableBase):
    value: str  # type: ignore


@dataclass
class InitVariableOverFieldDiamond(UnchangedInitVariable, ChangedToField):
    pass


@dataclass
class DiamondDescendant(InitVariableOverFieldDiamond):
    value: str


@dataclass
class FieldBase:
    value: int


@dataclass
class UnchangedField(FieldBase):
    pass


@dataclass
class ChangedField(FieldBase):
    value: str  # type: ignore


@dataclass
class FieldDiamond(UnchangedField, ChangedField):
    pass


@dataclass
class GenericInitVariableBase(Generic[T]):
    value: InitVar[T]


@dataclass
class UnchangedGenericInitVariable(GenericInitVariableBase[int]):
    pass


@dataclass
class ChangedGenericInitVariable(GenericInitVariableBase[int]):
    value: InitVar[str]  # type: ignore


@dataclass
class GenericInitVariableDiamond(UnchangedGenericInitVariable, ChangedGenericInitVariable):
    pass


@dataclass
class QuotedTarget:
    name: str


@dataclass
class QuotedInitVariableBase:
    value: InitVar["list[QuotedTarget]"]


@dataclass
class UnchangedQuotedInitVariable(QuotedInitVariableBase):
    pass


@dataclass
class ChangedQuotedInitVariable(QuotedInitVariableBase):
    value: InitVar[str]  # type: ignore


@dataclass
class QuotedInitVariableDiamond(UnchangedQuotedInitVariable, ChangedQuotedInitVariable):
    pass


def interface_body(target: type[Any]) -> str:
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = result.typescript_schema_str
    start = schema.index(f"interface {target.__name__}")
    return schema[start : schema.index("}\n", start)]


def accepts(target: type[Any], value: object) -> bool:
    try:
        TypeAdapter(target).validate_python({"value": value})
    except ValidationError:
        return False
    return True


@pytest.mark.parametrize(
    ("target", "expected", "accepted", "rejected"),
    [
        (InitVariableDiamond, "number", 1, "text"),
        (InitVariableDiamondChangedFirst, "string", "text", 1),
        (FieldDiamond, "number", 1, "text"),
    ],
)
def test_diamond_uses_the_type_of_the_winning_field(
    target: type[Any], expected: str, accepted: object, rejected: object
) -> None:
    assert f"    value: {expected};\n" in interface_body(target)
    assert accepts(target, accepted)
    assert not accepts(target, rejected)


def test_diamond_applies_the_type_arguments_of_the_winning_field() -> None:
    assert "    value: number;\n" in interface_body(GenericInitVariableDiamond)


def test_diamond_resolves_a_quoted_type_where_the_winning_field_is_declared() -> None:
    assert "    value: QuotedTarget[];\n" in interface_body(QuotedInitVariableDiamond)


def test_diamond_projects_the_losing_init_variable_away() -> None:
    assert interface_body(InitVariableDiamond).startswith(
        'interface InitVariableDiamond extends Omit<UnchangedInitVariable, "value">, Omit<ChangedInitVariable, "value"> {\n'
    )


def test_descendant_sees_the_winning_init_variable_of_a_diamond() -> None:
    assert "    value: number;\n" in interface_body(InitVariableOverFieldDiamond)
    body = interface_body(DiamondDescendant)
    assert body.startswith('interface DiamondDescendant extends Omit<InitVariableOverFieldDiamond, "value"> {\n')
    assert "    value: string;\n" in body
