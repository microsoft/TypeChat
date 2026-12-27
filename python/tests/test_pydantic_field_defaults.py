from dataclasses import InitVar, dataclass, field
from pathlib import Path
import shutil
import subprocess
from typing import Annotated, Any, Callable, ClassVar, Generic, TypeVar, cast

import pydantic
import pydantic.dataclasses
import pytest

from typechat import Failure, Success, TypeChatValidator, python_type_to_typescript_schema

T = TypeVar("T")
# Pyright only partly knows the type of `Field` when it checks for Python 3.13 or later.
Field: Any = cast(Any, pydantic).Field

REQUIRED: list[tuple[str, Any, Any]] = [
    ("description", str, Field(description="The name")),
    ("constraint", str, Field(min_length=1)),
    ("ellipsis", str, Field(..., description="The name")),
    ("keyword only", str, Field(kw_only=True, description="The name")),
    ("nested", str, field(default=Field(description="The name"))),
    ("nested computed", str, field(init=False, default=Field(description="The name"))),
    ("init variable", InitVar[str], Field(description="The name")),
    ("annotated description", Annotated[str, Field(description="The name")], Field(min_length=1)),
]

OPTIONAL: list[tuple[str, Any, Any]] = [
    ("default", str, Field(default="a", description="The name")),
    ("positional default", str, Field("a")),
    ("none", str | None, Field(default=None)),
    ("factory", str, Field(default_factory=str)),
    ("nested default", str, field(default=Field("a"))),
    ("init variable default", InitVar[str], Field("a")),
    ("annotated default", Annotated[str, Field(default="a")], Field(description="The name")),
    ("annotated factory", Annotated[str, Field(default_factory=str)], Field(description="The name")),
    ("annotated, not an input", Annotated[str, Field(init=False)], Field(description="The name")),
    ("not an input", str, Field(init=False)),
    ("only an init variable", str, Field(init_var=True)),
]


@pytest.mark.parametrize("decorate", [dataclass, pydantic.dataclasses.dataclass], ids=["stdlib", "pydantic"])
@pytest.mark.parametrize(
    ("annotation", "default", "optional"),
    [
        *(pytest.param(annotation, default, False, id=name) for name, annotation, default in REQUIRED),
        *(pytest.param(annotation, default, True, id=name) for name, annotation, default in OPTIONAL),
    ],
)
def test_optionality_matches_the_validator(
    decorate: Callable[[type[Any]], type[Any]], annotation: Any, default: Any, optional: bool
) -> None:
    if type(default) is type(field()):
        # `@dataclass` changes the field it is given, so do not share one between tests.
        default = field(default=default.default, init=default.init)
    target = decorate(type("Target", (), {"__annotations__": {"name": annotation}, "name": default}))

    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert f"    name{'?' if optional else ''}: string" in result.typescript_schema_str

    validated = TypeChatValidator(target).validate_object({})
    assert isinstance(validated, Success if optional else Failure)


@dataclass
class Described:
    value: int = Field(description="The value")


@dataclass
class Inherited(Described):
    pass


@dataclass
class Box(Generic[T]):
    value: T = Field(description="The value")


@dataclass
class IntBox(Box[int]):
    pass


@dataclass
class Plain:
    value: int


@dataclass
class Defaulted:
    value: int = 1


@dataclass
class DescribedOverPlain(Described, Plain):
    pass


@dataclass
class DescribedOverDefaulted(Described, Defaulted):
    pass


@dataclass
class DefaultedOverDescribed(Defaulted, Described):
    pass


@dataclass
class DefaultRedeclared(Described):
    value: int = 1


@dataclass
class DescriptionRedeclared(Defaulted):
    value: int = Field(description="The value")


@dataclass
class ClassVariable:
    value: ClassVar[int] = Field(description="The value")


@dataclass
class DefaultOverClassVariable(ClassVariable):
    value: int = 1  # type: ignore


@dataclass
class BareClassVariable:
    value: ClassVar = Field(description="The value")


@dataclass
class DefaultOverBareClassVariable(BareClassVariable):
    value: int = 1


@dataclass
class DescribedDefault:
    value: int = Field(default=2, description="The value")


@dataclass
class DefaultRedeclaredAgain(DescribedDefault):
    value: int = 1


# Without `@dataclass`, validation keeps using the field of the base.
class UndecoratedDefault(Plain):
    value: Annotated[int, Field(default=1)]


class UndecoratedDefaultOverDescribed(Described):
    value: Annotated[int, Field(default=1)]


@dataclass
class DecoratedAgain(UndecoratedDefaultOverDescribed):
    pass


@pydantic.dataclasses.dataclass
class DecoratedAgainByPydantic(UndecoratedDefaultOverDescribed):
    pass


@dataclass
class Computed:
    value: int = field(init=False)


@dataclass
class InputOverComputed(Computed):
    value: int


_shared: Any = Field(description="The value")


@dataclass
class QuotedAlias:
    Value = int
    value: "Value" = _shared


@dataclass
class QuotedAliasRedeclared(QuotedAlias):
    Value = Annotated[int, Field(default=1)]
    value: "Value" = _shared


class UndecoratedOverClassVariable(ClassVariable):
    value: int  # type: ignore


@dataclass
class DefaultAndFactory:
    value: Annotated[int, Field(default=1)] = Field(default_factory=int)


@dataclass
class RequiredOverDefaultAndFactory(DefaultAndFactory):
    value: int = Field(description="The value")


@dataclass
class AnnotatedDefault:
    value: Annotated[int, Field(default=1)] = Field(description="The value")


class UndecoratedOverAnnotatedDefault(AnnotatedDefault):
    value: int


@dataclass
class DescribedItem:
    item: Described


@dataclass
class PlainItem:
    item: Plain


@dataclass
class NestedDescribed(DescribedItem, PlainItem):  # type: ignore
    pass


@dataclass
class InitVariable:
    value: InitVar[int] = Field(description="The value")


@dataclass
class DefaultedInitVariable(InitVariable):
    value: InitVar[int] = 1


@dataclass
class OptionalInitVariable:
    value: InitVar[int] = 1


@dataclass
class RequiredInitVariableFirst(InitVariable, OptionalInitVariable):
    pass


@dataclass
class OptionalInitVariableFirst(OptionalInitVariable, InitVariable):
    pass


INHERITED: list[tuple[type[Any], str, bool]] = [
    (Inherited, "interface Inherited extends Described {\n    value: number;\n", False),
    (IntBox, "interface IntBox extends Box<number> {\n    value: number;\n", False),
    (DescribedOverPlain, "interface DescribedOverPlain extends Described, Plain {\n    value: number;\n", False),
    (
        DescribedOverDefaulted,
        "interface DescribedOverDefaulted extends Described, Defaulted {\n    value: number;\n",
        False,
    ),
    (
        DefaultedOverDescribed,
        'interface DefaultedOverDescribed extends Defaulted, Omit<Described, "value"> {\n    value?: number;\n',
        True,
    ),
    (
        DefaultRedeclared,
        'interface DefaultRedeclared extends Omit<Described, "value"> {\n    value?: number;\n',
        True,
    ),
    (DescriptionRedeclared, "interface DescriptionRedeclared extends Defaulted {\n    value: number;\n", False),
    (
        UndecoratedDefaultOverDescribed,
        "interface UndecoratedDefaultOverDescribed extends Described {\n    value: number;\n",
        False,
    ),
    (
        DecoratedAgain,
        "interface DecoratedAgain extends UndecoratedDefaultOverDescribed {\n    value: number;\n",
        False,
    ),
    (
        DecoratedAgainByPydantic,
        "interface DecoratedAgainByPydantic extends UndecoratedDefaultOverDescribed {\n    value: number;\n",
        False,
    ),
    (NestedDescribed, "interface NestedDescribed extends DescribedItem, PlainItem {\n    item: Described;\n", False),
    (
        RequiredInitVariableFirst,
        'extends Omit<InitVariable, "value">, Omit<OptionalInitVariable, "value"> {\n    value: number;\n',
        False,
    ),
    (
        OptionalInitVariableFirst,
        'extends Omit<OptionalInitVariable, "value">, Omit<InitVariable, "value"> {\n    value?: number;\n',
        True,
    ),
    (
        DefaultedInitVariable,
        'interface DefaultedInitVariable extends Omit<InitVariable, "value"> {\n    value?: number;\n',
        True,
    ),
]

_TSC = Path(__file__).parents[1] / "node_modules" / "typescript" / "bin" / "tsc"


@pytest.mark.parametrize(("target", "expected", "optional"), INHERITED)
def test_inherited_optionality_matches_the_validator(target: type[Any], expected: str, optional: bool) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert expected in result.typescript_schema_str
    assert isinstance(TypeChatValidator(target).validate_object({}), Success if optional else Failure)


@pytest.mark.parametrize(
    ("target", "expected", "optional"),
    [
        (
            DefaultRedeclaredAgain,
            "interface DefaultRedeclaredAgain extends DescribedDefault {\n    value?: number;\n",
            True,
        ),
        (
            DefaultOverClassVariable,
            "interface DefaultOverClassVariable extends ClassVariable {\n    value?: number;\n",
            True,
        ),
        (
            DefaultOverBareClassVariable,
            "interface DefaultOverBareClassVariable extends BareClassVariable {\n    value?: number;\n",
            True,
        ),
        (
            UndecoratedOverAnnotatedDefault,
            "interface UndecoratedOverAnnotatedDefault extends AnnotatedDefault {\n    value?: number;\n",
            True,
        ),
        (InputOverComputed, "interface InputOverComputed extends Computed {\n    value: number;\n", False),
        (
            QuotedAliasRedeclared,
            'interface QuotedAliasRedeclared extends Omit<QuotedAlias, "value"> {\n    value?: number;\n',
            True,
        ),
        (
            UndecoratedOverClassVariable,
            "interface UndecoratedOverClassVariable extends ClassVariable {\n    value?: number;\n",
            True,
        ),
        (
            RequiredOverDefaultAndFactory,
            "interface RequiredOverDefaultAndFactory extends DefaultAndFactory {\n    value: number;\n",
            False,
        ),
        (UndecoratedDefault, "interface UndecoratedDefault extends Plain {\n    value: number;\n", False),
    ],
)
def test_unchanged_schemas_match_the_validator(target: type[Any], expected: str, optional: bool) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert expected in result.typescript_schema_str
    assert isinstance(TypeChatValidator(target).validate_object({}), Success if optional else Failure)


@dataclass
class QuotedAliasInherited(QuotedAlias):
    pass


@dataclass
class QuotedAliasDiamond(QuotedAliasInherited, QuotedAliasRedeclared):
    pass


@pytest.mark.parametrize("target", [*(target for target, _, _ in INHERITED), QuotedAliasDiamond])
def test_inherited_schema_compiles(target: type[Any], tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    schema = tmp_path / "schema.ts"
    schema.write_text(python_type_to_typescript_schema(target).typescript_schema_str, encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
