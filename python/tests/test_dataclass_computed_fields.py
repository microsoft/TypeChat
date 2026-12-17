import asyncio
from dataclasses import dataclass, field
from datetime import date

from pydantic import TypeAdapter

from typechat import PromptSection, Success, TypeChatJsonTranslator, TypeChatValidator, python_type_to_typescript_schema


@dataclass
class Booking:
    iso_day: str
    day: date = field(init=False)

    def __post_init__(self) -> None:
        self.day = date.fromisoformat(self.iso_day)


class BookingModel:
    async def complete(self, prompt: str | list[PromptSection]) -> Success[str]:
        return Success('{"iso_day": "2026-03-04"}')


def test_translator_does_not_require_a_schema_for_a_computed_field() -> None:
    translator = TypeChatJsonTranslator(BookingModel(), TypeChatValidator(Booking), Booking)
    assert "    iso_day: string;" in translator.schema_str
    assert "    day:" not in translator.schema_str
    result = asyncio.run(translator.translate("Book March 4, 2026."))
    assert isinstance(result, Success)
    assert result.value.day == date(2026, 3, 4)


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
