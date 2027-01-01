import inspect
from dataclasses import InitVar, dataclass, field
import json
from pathlib import Path
import shutil
import subprocess
from typing import Annotated, Any, Callable, ClassVar, Generic, TypeVar, cast

import pydantic
import pydantic.dataclasses
import pytest
from typing_extensions import Self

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


@dataclass
class QuotedAliasInherited(QuotedAlias):
    pass


@dataclass
class QuotedAliasDiamond(QuotedAliasInherited, QuotedAliasRedeclared):
    pass


@pydantic.dataclasses.dataclass
class QuotedAliasDiamondByPydantic(QuotedAliasInherited, QuotedAliasRedeclared):
    pass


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


@dataclass
class MaskedByClassVariable(Described):
    value: ClassVar[int] = 1  # type: ignore


@dataclass
class DefaultOverMasked(MaskedByClassVariable):
    value: int = 2  # type: ignore


@dataclass
class RequiredOverMasked(MaskedByClassVariable):
    value: int = Field(description="The value")  # type: ignore


@dataclass
class PlainMaskedByClassVariable(Plain):
    value: ClassVar[int] = 1  # type: ignore


@dataclass
class ClassVariableFirst(ClassVariable, Described):
    pass


@dataclass
class ClassVariableLast(Described, ClassVariable):
    pass


@pydantic.dataclasses.dataclass
class DescribedByPydantic:
    value: int = Field(description="The value")


@pydantic.dataclasses.dataclass
class MaskedByPydantic(DescribedByPydantic):
    value: ClassVar[int] = 1  # type: ignore


# Without `@dataclass`, validation still asks for the field of the base.
class UndecoratedClassVariable(Described):
    value: ClassVar[int] = 1  # type: ignore


@dataclass
class ClassVariableAgain(UndecoratedClassVariable):
    value: ClassVar[int] = 2


@dataclass
class DefaultOverUndecorated(UndecoratedClassVariable):
    value: int = 2  # type: ignore


class PlainUndecoratedClassVariable(Plain):
    value: ClassVar[int] = 1  # type: ignore


@dataclass
class PlainClassVariableAgain(PlainUndecoratedClassVariable):
    value: ClassVar[int] = 2


@dataclass
class OtherTypeOverUndecorated(PlainUndecoratedClassVariable):
    value: str = ""  # type: ignore


@dataclass
class ClassVariableWithoutValue(Plain):
    value: ClassVar[int]  # type: ignore


# Without `@dataclass`, validation keeps the class variable of the base.
class UndecoratedOverClassVariableWithoutValue(ClassVariableWithoutValue):
    value: int  # type: ignore


@dataclass
class QuotedClassVariableWithoutValue(Plain):
    value: "ClassVar[int]"  # type: ignore


class UndecoratedOverQuotedClassVariable(QuotedClassVariableWithoutValue):
    value: int  # type: ignore


@dataclass
class PlainInitVariable:
    value: InitVar[int]


class UndecoratedFieldOverInitVariable(PlainInitVariable):
    value: int


class UndecoratedClassVariableOverInitVariable(UndecoratedFieldOverInitVariable):
    value: ClassVar[int] = 1  # type: ignore


class UndecoratedInitVariableOverClassVariable(ClassVariableWithoutValue):
    value: InitVar[int]  # type: ignore


class UndecoratedFieldAgain(UndecoratedInitVariableOverClassVariable):
    value: int


class UndecoratedClassVariableOverPlainInitVariable(PlainInitVariable):
    value: ClassVar[int] = 1  # type: ignore


# Validation evaluates "Value" in the first class that annotates the name.
class UndecoratedClassVariableWithDefault(QuotedAlias):
    Value = Annotated[int, Field(default=4)]
    value: ClassVar[int] = 1  # type: ignore


class UndecoratedClassVariableWithOtherType(QuotedAlias):
    Value = Annotated[str, Field(default="a")]
    value: ClassVar[int] = 1  # type: ignore


@dataclass
class DecoratedOtherType(UndecoratedClassVariableWithOtherType):
    pass


# If "Value" is a ClassVar there, validation uses the next class.
class UndecoratedClassVariableAlias(QuotedAlias):
    Value = ClassVar[int]
    value: "Value" = 1


@dataclass
class AnnotatedClassVariable:
    value: Annotated[ClassVar[int], "note"] = Field(description="The value")


class UndecoratedOverAnnotatedClassVariable(AnnotatedClassVariable):
    value: int  # type: ignore


@dataclass
class MaskedByAnnotatedClassVariable(Described):
    value: Annotated[ClassVar[int], "note"] = 1  # type: ignore


@dataclass
class AnnotatedClassVariableOverInitVariable(PlainInitVariable):
    value: Annotated[ClassVar[int], "note"] = 1  # type: ignore


@dataclass
class ClassVariableOverUndecorated(UndecoratedClassVariableOverPlainInitVariable):
    value: ClassVar[int] = 2


@dataclass
class InitVariableOverUndecorated(UndecoratedClassVariableOverPlainInitVariable):
    value: InitVar[int] = 2  # type: ignore


class UndecoratedAnnotatedClassVariable(PlainInitVariable):
    value: Annotated[ClassVar[int], "note"] = 1  # type: ignore


@dataclass
class DefaultOverUndecoratedAnnotated(UndecoratedAnnotatedClassVariable):
    value: int = 2  # type: ignore


@dataclass
class DefaultedText:
    value: str = "a"


class UndecoratedOverNumberAndText(Plain, DefaultedText):
    value: ClassVar[int] = 1  # type: ignore


class UndecoratedOverTextAndNumber(DefaultedText, Plain):
    value: ClassVar[int] = 1  # type: ignore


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
    (
        QuotedAliasDiamond,
        'interface QuotedAliasDiamond extends Omit<QuotedAliasInherited, "value">, QuotedAliasRedeclared {\n'
        + "    value?: number;\n",
        True,
    ),
    (
        QuotedAliasDiamondByPydantic,
        'extends Omit<QuotedAliasInherited, "value">, QuotedAliasRedeclared {\n    value?: number;\n',
        True,
    ),
    (MaskedByClassVariable, 'interface MaskedByClassVariable extends Omit<Described, "value"> {\n}\n', True),
    (DefaultOverMasked, "interface DefaultOverMasked extends MaskedByClassVariable {\n    value?: number;\n", True),
    (RequiredOverMasked, "interface RequiredOverMasked extends MaskedByClassVariable {\n    value: number;\n", False),
    (PlainMaskedByClassVariable, 'interface PlainMaskedByClassVariable extends Omit<Plain, "value"> {\n}\n', True),
    (ClassVariableFirst, 'interface ClassVariableFirst extends ClassVariable, Omit<Described, "value"> {\n}\n', True),
    (ClassVariableLast, "interface ClassVariableLast extends Described, ClassVariable {\n    value: number;\n", False),
    (MaskedByPydantic, 'interface MaskedByPydantic extends Omit<DescribedByPydantic, "value"> {\n}\n', True),
    (
        ClassVariableAgain,
        'interface ClassVariableAgain extends Omit<UndecoratedClassVariable, "value"> {\n}\n',
        True,
    ),
    (
        DefaultOverUndecorated,
        'interface DefaultOverUndecorated extends Omit<UndecoratedClassVariable, "value"> {\n    value?: number;\n',
        True,
    ),
    (
        PlainClassVariableAgain,
        'interface PlainClassVariableAgain extends Omit<PlainUndecoratedClassVariable, "value"> {\n}\n',
        True,
    ),
    (
        OtherTypeOverUndecorated,
        'extends Omit<PlainUndecoratedClassVariable, "value"> {\n    value?: string;\n',
        True,
    ),
    (
        UndecoratedOverClassVariableWithoutValue,
        "extends ClassVariableWithoutValue {\n    value?: number;\n",
        True,
    ),
    (
        UndecoratedOverQuotedClassVariable,
        "extends QuotedClassVariableWithoutValue {\n    value?: number;\n",
        True,
    ),
    (
        UndecoratedClassVariableOverInitVariable,
        'extends Omit<UndecoratedFieldOverInitVariable, "value"> {\n    value: number;\n',
        False,
    ),
    (
        UndecoratedFieldAgain,
        'extends Omit<UndecoratedInitVariableOverClassVariable, "value"> {\n    value?: number;\n',
        True,
    ),
    (UndecoratedClassVariable, "interface UndecoratedClassVariable extends Described {\n    value: number;\n", False),
    (
        UndecoratedClassVariableOverPlainInitVariable,
        "interface UndecoratedClassVariableOverPlainInitVariable extends PlainInitVariable {\n}\n",
        False,
    ),
    (UndecoratedClassVariableWithDefault, 'extends Omit<QuotedAlias, "value"> {\n    value?: number;\n', True),
    (UndecoratedClassVariableWithOtherType, 'extends Omit<QuotedAlias, "value"> {\n    value?: string;\n', True),
    (DecoratedOtherType, "extends UndecoratedClassVariableWithOtherType {\n    value?: string;\n", True),
    (UndecoratedClassVariableAlias, "extends QuotedAlias {\n    value: number;\n", False),
    (AnnotatedClassVariable, "interface AnnotatedClassVariable {\n}\n", True),
    (UndecoratedOverAnnotatedClassVariable, "extends AnnotatedClassVariable {\n    value?: number;\n", True),
    (MaskedByAnnotatedClassVariable, 'extends Omit<Described, "value"> {\n}\n', True),
    (AnnotatedClassVariableOverInitVariable, 'extends Omit<PlainInitVariable, "value"> {\n}\n', True),
    (
        ClassVariableOverUndecorated,
        'extends Omit<UndecoratedClassVariableOverPlainInitVariable, "value"> {\n}\n',
        True,
    ),
    (
        InitVariableOverUndecorated,
        'extends Omit<UndecoratedClassVariableOverPlainInitVariable, "value"> {\n    value?: number;\n',
        True,
    ),
    (
        DefaultOverUndecoratedAnnotated,
        'extends Omit<UndecoratedAnnotatedClassVariable, "value"> {\n    value?: number;\n',
        True,
    ),
    (UndecoratedOverNumberAndText, 'extends Plain, Omit<DefaultedText, "value"> {\n    value: number;\n', False),
    (UndecoratedOverTextAndNumber, 'extends DefaultedText, Omit<Plain, "value"> {\n    value?: string;\n', True),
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


def check_assignment(target: type[Any], value: Any, accepted: bool, tmp_path: Path) -> None:
    """Check that TypeScript accepts `value` as a `target`, or refuses it, and accepts the rest of the schema."""
    node = shutil.which("node")
    if node is None or not _TSC.exists():
        pytest.skip("TypeScript is not installed; run `npm ci` in the python directory.")
    source = [
        python_type_to_typescript_schema(target).typescript_schema_str,
        "" if accepted else "// @ts-expect-error",
        f"const input: {target.__name__} = {json.dumps(value)};",
    ]
    schema = tmp_path / "schema.ts"
    schema.write_text("\n".join(source), encoding="utf-8")
    completed = subprocess.run(
        [node, str(_TSC), "--strict", "--noEmit", str(schema)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=120,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr


@pytest.mark.parametrize(("target", "optional"), [(target, optional) for target, _, optional in INHERITED])
def test_inherited_schema_compiles(target: type[Any], optional: bool, tmp_path: Path) -> None:
    value: Any = {"item": {}} if target is NestedDescribed else {}
    check_assignment(target, value, optional, tmp_path)


@dataclass
class DefaultedHolder:
    node: Defaulted


@dataclass
class PlainHolder:
    node: Plain


@dataclass
class UndecoratedHolder:
    node: UndecoratedClassVariable


@dataclass
class DefaultedOverUndecoratedNode(DefaultedHolder, UndecoratedHolder):  # type: ignore
    pass


@dataclass
class PlainOverUndecoratedNode(PlainHolder, UndecoratedHolder):  # type: ignore
    pass


@pytest.mark.parametrize(
    ("target", "expected", "accepted"),
    [
        (DefaultedOverUndecoratedNode, 'extends DefaultedHolder, Omit<UndecoratedHolder, "node"> {', True),
        (PlainOverUndecoratedNode, "extends PlainHolder, UndecoratedHolder {", False),
    ],
)
def test_undecorated_class_is_compared_with_the_field_it_keeps(
    target: type[Any], expected: str, accepted: bool, tmp_path: Path
) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert expected in result.typescript_schema_str
    assert isinstance(TypeChatValidator(target).validate_object({"node": {}}), Success if accepted else Failure)
    check_assignment(target, {"node": {}}, accepted, tmp_path)


# Pydantic can't resolve `Value` in this class, so it can't validate it either.
@dataclass
class OtherAliasHolder:
    Value = int
    value: "Value" = Field(description="The value")


class UndecoratedWithoutAlias(OtherAliasHolder):
    value: int


def test_annotation_that_pydantic_cannot_resolve() -> None:
    result = python_type_to_typescript_schema(UndecoratedWithoutAlias)
    assert result.errors == []
    assert "interface UndecoratedWithoutAlias extends OtherAliasHolder {\n    value: number;\n" in result.typescript_schema_str


@dataclass
class DescribedNode:
    node: Described


@dataclass
class DefaultedNode(DescribedNode):
    node: DefaultRedeclared  # type: ignore


@dataclass
class PlainNode:
    node: Plain


@dataclass
class MaskedNode(PlainNode):
    node: PlainMaskedByClassVariable  # type: ignore


@dataclass
class DescribedWithSelf:
    value: int = Field(description="The value")
    child: Self | None = None


@dataclass
class DefaultedWithSelf(DescribedWithSelf):
    value: int = 1


@dataclass
class MaskedWithSelf(DescribedWithSelf):
    value: ClassVar[int] = 1  # type: ignore


COMBINED: list[tuple[type[Any], Any, bool]] = [
    (DefaultedNode, {"node": {}}, True),
    (DefaultedNode, {"node": {"value": 2}}, True),
    (DefaultedNode, {}, False),
    (MaskedNode, {"node": {}}, True),
    (MaskedNode, {}, False),
    (DefaultedWithSelf, {"child": {}}, True),
    (DefaultedWithSelf, {"child": {"value": "a"}}, False),
    (MaskedWithSelf, {"child": {}}, True),
]


@pytest.mark.parametrize(("target", "value", "accepted"), COMBINED)
def test_nested_and_self_types_match_the_validator(target: type[Any], value: Any, accepted: bool) -> None:
    result = python_type_to_typescript_schema(target)
    assert result.errors == []
    assert isinstance(TypeChatValidator(target).validate_object(value), Success if accepted else Failure)


@pytest.mark.parametrize(("target", "value", "accepted"), COMBINED)
def test_nested_and_self_types_compile(target: type[Any], value: Any, accepted: bool, tmp_path: Path) -> None:
    check_assignment(target, value, accepted, tmp_path)


def test_annotations_are_read_once_per_class(monkeypatch: pytest.MonkeyPatch) -> None:
    # Reading them again to look up the class that declares each field makes conversion quadratic.
    reads: list[int] = []
    get_annotations = inspect.get_annotations

    for size in (5, 20):
        namespace: dict[str, Any] = {f"field{index}": Field(description="The value") for index in range(size)}
        namespace["__annotations__"] = {name: int for name in namespace}
        Wide: Any = dataclass(type("Wide", (), namespace))
        read: list[object] = []

        def counting_get_annotations(obj: Any, **options: Any) -> Any:
            read.append(obj)
            return get_annotations(obj, **options)

        monkeypatch.setattr(inspect, "get_annotations", counting_get_annotations)
        assert python_type_to_typescript_schema(Wide).errors == []
        reads.append(read.count(Wide))

    assert reads[0] == reads[1]


def test_field_info_without_init(monkeypatch: pytest.MonkeyPatch) -> None:
    # Pydantic 2.5, which is still allowed, has no `FieldInfo.init`.
    class OlderFieldInfo:
        def is_required(self) -> bool:
            return True

    def older_from_annotated_attribute(*_: Any) -> OlderFieldInfo:
        return OlderFieldInfo()

    monkeypatch.setattr(pydantic.fields.FieldInfo, "from_annotated_attribute", older_from_annotated_attribute)

    result = python_type_to_typescript_schema(Described)
    assert result.errors == []
    assert "    value: number;" in result.typescript_schema_str
