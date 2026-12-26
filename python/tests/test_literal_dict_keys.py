from collections.abc import Mapping, MutableMapping
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
import shutil
import subprocess
import sys
from typing import Annotated, Any, Generic, Literal, NewType, TypeVar

import pytest
from typing_extensions import TypeAliasType, TypedDict

from typechat import Failure, Success, TypeChatValidator, python_type_to_typescript_schema

T = TypeVar("T")


class Color(str, Enum):
    RED = "red"
    BLUE = "blue"


Size = TypeAliasType("Size", Literal["small", "large"])
SizeId = NewType("SizeId", Literal["small", "large"])  # type: ignore
SizeOverId = TypeAliasType("SizeOverId", SizeId)  # type: ignore
IdOverSize = NewType("IdOverSize", Size)  # type: ignore
Either = TypeAliasType("Either", Literal["small"] | T, type_params=(T,))


class Stock(TypedDict):
    counts: dict[Literal["small", "large"], int]


class AliasStock(TypedDict):
    counts: dict[Size, int]


class GenericAliasStock(TypedDict):
    counts: dict[Either[Literal["large"]], int]


class UnionStock(TypedDict):
    counts: dict[Literal["small"] | Literal["large"], int]


class AnnotatedStock(TypedDict):
    counts: Mapping[Annotated[Literal["small", "large"], "The size"], int]


class MutableStock(TypedDict):
    counts: MutableMapping[Literal["small", "large"], int]


class NewTypeStock(TypedDict):
    counts: dict[SizeId, int]  # type: ignore


class AliasOverNewTypeStock(TypedDict):
    counts: dict[SizeOverId, int]


class NewTypeOverAliasStock(TypedDict):
    counts: dict[Annotated[IdOverSize, "The size"], int]  # type: ignore


@dataclass
class DataclassStock:
    counts: dict[Literal["small", "large"], int]


STOCKS: list[tuple[type[Any], str]] = [
    (Stock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AliasStock, "globalThis.Partial<Record<Size, number>>"),
    (GenericAliasStock, 'globalThis.Partial<Record<Either<"large">, number>>'),
    (UnionStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AnnotatedStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (MutableStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (NewTypeStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
    (AliasOverNewTypeStock, "globalThis.Partial<Record<SizeOverId, number>>"),
    (NewTypeOverAliasStock, "globalThis.Partial<Record<Size, number>>"),
    (DataclassStock, 'globalThis.Partial<Record<"small" | "large", number>>'),
]


@pytest.mark.parametrize(("target", "expected"), STOCKS)
def test_literal_keys_match_the_validator(target: type[Any], expected: str) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert f"    counts: {expected};\n" in result.typescript_schema_str

    validator = TypeChatValidator(target)
    # Every key is optional, but no other key is allowed.
    for counts in ({}, {"small": 1}, {"small": 1, "large": 2}):
        assert isinstance(validator.validate_object({"counts": counts}), Success)
    assert isinstance(validator.validate_object({"counts": {"medium": 1}}), Failure)


def test_enum_members_are_string_literal_keys() -> None:
    target = TypedDict("target", {"counts": dict[Literal[Color.RED], int]})
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert '    counts: globalThis.Partial<Record<"red", number>>;\n' in result.typescript_schema_str
    assert isinstance(TypeChatValidator(target).validate_object({"counts": {"red": 1}}), Success)


class OtherKeys(TypedDict):
    text: dict[str, int]
    text_or_literal: dict[str | Literal["small"], int]
    number: dict[int, int]
    mixed: dict[Literal["small", 1], int]


def test_other_keys_are_unchanged() -> None:
    result = python_type_to_typescript_schema(OtherKeys)
    assert result.errors == []
    assert result.typescript_schema_str == (
        "interface OtherKeys {\n"
        "    text: Record<string, number>;\n"
        "    text_or_literal: Record<string, number>;\n"
        "    number: Record<number, number>;\n"
        "    mixed: Record<string, number>;\n"
        "}\n"
    )


def test_recursive_key_alias_keeps_text_keys() -> None:
    if sys.version_info < (3, 12):
        pytest.skip("requires python 3.12 or higher")

    namespace: dict[str, Any] = {"Literal": Literal}
    exec("type Loop = Literal['small'] | Loop", namespace)
    target = TypedDict("target", {"counts": dict[namespace["Loop"], int]})  # type: ignore
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert "    counts: Record<string, number>;\n" in result.typescript_schema_str


@dataclass
class Partial:
    value: int


class ClassNamedPartial(TypedDict):
    partial: Partial
    counts: dict[Literal["small"], int]


NamedPartial = TypeVar("Partial")  # type: ignore


@dataclass
class ParameterNamedPartial(Generic[NamedPartial]):
    item: NamedPartial
    counts: dict[Literal["small"], int]


@dataclass
class NarrowValues:
    counts: dict[Literal["small", "large"], Literal[1]]


@dataclass
class WideValues:
    counts: dict[Literal["small", "large"], int]


@dataclass
class NarrowWins(NarrowValues, WideValues):  # type: ignore
    pass


@dataclass
class WideWins(WideValues, NarrowValues):  # type: ignore
    pass


@dataclass
class ReorderedKeys:
    counts: dict[Literal["large", "small"], Literal[1]]


@dataclass
class AliasKeys:
    counts: dict[Size, int]


@dataclass
class FewerKeys:
    counts: dict[Literal["small"], int]


@dataclass
class OtherKeysOnly:
    counts: dict[Literal["medium"], int]


@dataclass
class ReorderedWins(ReorderedKeys, WideValues):  # type: ignore
    pass


@dataclass
class AliasWins(AliasKeys, WideValues):
    pass


@dataclass
class FewerWins(FewerKeys, WideValues):  # type: ignore
    pass


@dataclass
class MoreWins(WideValues, FewerKeys):  # type: ignore
    pass


@dataclass
class DisjointWins(OtherKeysOnly, WideValues):  # type: ignore
    pass


@pytest.mark.parametrize("target", [ReorderedWins, AliasWins, FewerWins, MoreWins])
def test_inherited_literal_keys_that_overlap_are_not_projected(target: type[Any]) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert "Omit<" not in result.typescript_schema_str


def test_inherited_literal_keys_without_overlap_are_projected() -> None:
    result = python_type_to_typescript_schema(DisjointWins)
    assert result.errors == []
    assert 'extends OtherKeysOnly, Omit<WideValues, "counts"> {\n' in result.typescript_schema_str


def test_inherited_literal_keys_are_projected_only_when_values_disagree() -> None:
    narrow = python_type_to_typescript_schema(NarrowWins)
    assert narrow.errors == []
    assert "interface NarrowWins extends NarrowValues, WideValues {\n" in narrow.typescript_schema_str

    wide = python_type_to_typescript_schema(WideWins)
    assert wide.errors == []
    assert 'interface WideWins extends WideValues, Omit<NarrowValues, "counts"> {\n' in wide.typescript_schema_str


@dataclass
class TextKeys:
    counts: dict[str, int]


@dataclass
class LiteralKeysWin(WideValues, TextKeys):  # type: ignore
    pass


@dataclass
class TextKeysWin(TextKeys, WideValues):  # type: ignore
    pass


_TSC = Path(__file__).parents[1] / "node_modules" / "typescript" / "bin" / "tsc"


@pytest.mark.parametrize(
    "target",
    [
        *(target for target, _ in STOCKS),
        ClassNamedPartial,
        ParameterNamedPartial,
        NarrowWins,
        WideWins,
        ReorderedWins,
        AliasWins,
        FewerWins,
        MoreWins,
        DisjointWins,
        LiteralKeysWin,
        TextKeysWin,
    ],
)
def test_literal_key_schema_compiles(target: type[Any], tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    result = python_type_to_typescript_schema(target)
    assert not result.errors
    schema = tmp_path / "schema.ts"
    # In a module, a type named `Partial` hides the built-in one instead of clashing with it.
    schema.write_text("export {};\n" + result.typescript_schema_str, encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
