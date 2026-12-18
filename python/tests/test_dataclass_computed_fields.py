import asyncio
import datetime as dt
import sys
from dataclasses import InitVar, dataclass, field
from typing import TYPE_CHECKING, Annotated, Any, ClassVar, Generic, TypeVar

import pytest
from pydantic import TypeAdapter

from typechat import PromptSection, Success, TypeChatJsonTranslator, TypeChatValidator, python_type_to_typescript_schema

if TYPE_CHECKING:
    from datetime import date, time


@dataclass
class Booking:
    iso_day: str
    day: dt.date = field(init=False)

    def __post_init__(self) -> None:
        self.day = dt.date.fromisoformat(self.iso_day)


@dataclass
class CheckedBooking:
    iso_day: str
    day: "date" = field(init=False)

    def __post_init__(self) -> None:
        self.day = dt.date.fromisoformat(self.iso_day)


@dataclass
class InheritedBooking(CheckedBooking):
    pass


T = TypeVar("T")


@dataclass
class Base(Generic[T]):
    iso_day: str
    day: T = field(init=False)


@dataclass
class Reservation(Base[dt.date]):
    def __post_init__(self) -> None:
        self.day = dt.date.fromisoformat(self.iso_day)


class BookingModel:
    async def complete(self, prompt: str | list[PromptSection]) -> Success[str]:
        return Success('{"iso_day": "2026-03-04"}')


@pytest.mark.parametrize("target", [Booking, CheckedBooking, InheritedBooking, Reservation])
def test_translator_does_not_require_a_schema_for_a_computed_field(target: type[Any]) -> None:
    schema = python_type_to_typescript_schema(target)
    assert not schema.errors
    translator = TypeChatJsonTranslator(BookingModel(), TypeChatValidator(target), target)
    assert "    iso_day: string;" in translator.schema_str
    assert "    day:" not in translator.schema_str
    assert "date" not in translator.schema_str
    assert "any" not in translator.schema_str
    result = asyncio.run(translator.translate("Book March 4, 2026."))
    assert isinstance(result, Success)
    assert result.value.day == dt.date(2026, 3, 4)


@pytest.mark.skipif(sys.version_info < (3, 14), reason="requires lazy annotations")
def test_signature_inspection_does_not_resolve_a_lazy_computed_annotation() -> None:
    @dataclass
    class LazyBooking:
        iso_day: str
        day: date = field(init=False)

    schema = python_type_to_typescript_schema(LazyBooking)
    assert not schema.errors
    assert "    iso_day: string;" in schema.typescript_schema_str
    assert "    day:" not in schema.typescript_schema_str


def test_computed_only_parameter_is_omitted_from_declaration_and_references() -> None:
    schema = python_type_to_typescript_schema(Reservation).typescript_schema_str
    assert "interface Reservation extends Base {" in schema
    assert "interface Base {" in schema


@dataclass
class Timed(Generic[T]):
    start: "time"
    item: T


@dataclass
class Schedule(Generic[T]):
    previous: "Schedule[Timed[T]] | None"
    entries: list[Base[T]]
    following: "Schedule[T] | None" = None


def test_parameter_forwarded_only_to_a_nested_computed_field_is_omitted() -> None:
    @dataclass
    class Calendar(Schedule[dt.date]):
        pass

    result = python_type_to_typescript_schema(Calendar)
    assert not result.errors
    assert "interface Calendar extends Schedule {" in result.typescript_schema_str
    assert "interface Schedule {" in result.typescript_schema_str
    assert "    previous: Schedule | null;" in result.typescript_schema_str
    assert "    entries: Base[];" in result.typescript_schema_str
    assert "    following?: Schedule | null;" in result.typescript_schema_str


@dataclass
class Left(Generic[T]):
    computed: T = field(init=False)
    right: "Right[T] | None" = None


@dataclass
class Right(Generic[T]):
    left: Left[T] | None = None


def test_mutually_recursive_fields_do_not_require_a_computed_only_parameter() -> None:
    @dataclass
    class Pair:
        first: Left[dt.date]
        second: Right[dt.date]

    translator = TypeChatJsonTranslator(BookingModel(), TypeChatValidator(Pair), Pair)
    schema = translator.schema_str
    assert "    first: Left;" in schema
    assert "    second: Right;" in schema
    assert "interface Left {\n    right?: Right | null;\n}" in schema
    assert "interface Right {\n    left?: Left | null;\n}" in schema


U = TypeVar("U")


@dataclass
class Swapped(Generic[T, U]):
    value: T
    computed: U = field(init=False)
    child: "Swapped[U, T] | None" = None


def test_recursive_parameter_used_by_a_child_input_still_requires_a_schema() -> None:
    @dataclass
    class Request:
        root: Swapped[int, dt.date]

    result = python_type_to_typescript_schema(Request)
    assert result.errors == ["date was not a TypedDict, dataclass, or type alias, and cannot be translated."]
    assert "interface Swapped<T, U> {" in result.typescript_schema_str
    assert "    child?: Swapped<U, T> | null;" in result.typescript_schema_str


def test_mixed_parameters_keep_input_specializations_in_bases_and_nested_fields() -> None:
    Item = TypeVar("Item")

    @dataclass
    class Mixed(Generic[T, Item]):
        items: "Annotated[list[Item], T]"
        computed: T = field(init=False)

    @dataclass
    class Batch(Mixed[dt.date, int]):
        others: list[Mixed[dt.date, str]]
        booking: Base[dt.date]

    result = python_type_to_typescript_schema(Batch)
    assert not result.errors
    schema = result.typescript_schema_str
    assert "interface Mixed<Item> {" in schema
    assert "interface Batch extends Mixed<number> {" in schema
    assert "    items: number[];" in schema
    assert "    others: Mixed<string>[];" in schema
    assert "    booking: Base;" in schema
    assert "date" not in schema
    assert "any" not in schema


def test_parameter_shared_with_an_input_still_reports_unsupported_types() -> None:
    @dataclass
    class Shared(Generic[T]):
        items: list[T]
        computed: T = field(init=False)

    @dataclass
    class Dates(Shared[dt.date]):
        pass

    result = python_type_to_typescript_schema(Dates)
    assert result.errors == ["date was not a TypedDict, dataclass, or type alias, and cannot be translated."]
    assert "interface Shared<T> {" in result.typescript_schema_str
    assert "extends Shared<date>" in result.typescript_schema_str
    with pytest.raises(ValueError, match="date was not a TypedDict"):
        TypeChatJsonTranslator(BookingModel(), TypeChatValidator(Dates), Dates)


def test_unresolved_input_is_not_hidden_by_a_computed_field() -> None:
    @dataclass
    class Input(CheckedBooking):
        start: "time"

    with pytest.raises(NameError, match="time"):
        python_type_to_typescript_schema(Input)


def test_undecorated_subclass_uses_its_own_input_annotations() -> None:
    @dataclass(frozen=True)
    class Parent:
        value: object
        details: object
        day: "date" = field(init=False)

    @dataclass
    class Details:
        note: str

    class Child(Parent):
        value: str
        details: Details

    result = python_type_to_typescript_schema(Child)
    assert not result.errors
    assert (
        "interface Child extends Parent {\n    value: string;\n    details: Details;\n}"
        in result.typescript_schema_str
    )


def test_redeclaring_a_computed_field_as_an_input_checks_the_new_type() -> None:
    @dataclass
    class Input(CheckedBooking):
        day: dt.date

    result = python_type_to_typescript_schema(Input)
    assert result.errors == ["date was not a TypedDict, dataclass, or type alias, and cannot be translated."]


def test_computed_field_does_not_hide_init_vars_or_defaulted_fields() -> None:
    @dataclass
    class Inputs(Generic[T]):
        day: "date" = field(init=False)
        seed: InitVar["T"]
        shared: "ClassVar[str]"
        count: int = field(init=False, default=0)
        labels: list[str] = field(init=False, default_factory=list)

    @dataclass
    class IntInputs(Inputs[int]):
        pass

    result = python_type_to_typescript_schema(IntInputs)
    assert not result.errors
    schema = result.typescript_schema_str
    assert "interface Inputs<T> {" in schema
    assert "extends Inputs<number>" in schema
    assert "    seed: T;" in schema
    assert "    count?: number;" in schema
    assert "    labels?: string[];" in schema
    assert "shared" not in schema


@dataclass
class Count:
    items: list[str]
    size: int = field(init=False)

    def __post_init__(self) -> None:
        self.size = len(self.items)


@dataclass
class NamedCount(Count):
    name: str


def test_inherited_computed_fields_are_not_required_in_the_prompt() -> None:
    assert "size" not in TypeAdapter(NamedCount).json_schema()["properties"]
    schema = python_type_to_typescript_schema(NamedCount)
    assert not schema.errors
    assert "size:" not in schema.typescript_schema_str
    assert "    name: string;" in schema.typescript_schema_str


def test_excluding_an_inherited_input_reports_the_conflict() -> None:
    @dataclass
    class Original:
        amount: int

    @dataclass
    class Computed(Original):
        amount: int = field(init=False)

    schema = python_type_to_typescript_schema(Computed)
    assert schema.errors == [
        "'Computed.amount' is excluded from the constructor, but a base class accepts it, which cannot be represented."
    ]
