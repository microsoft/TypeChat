from dataclasses import dataclass
from enum import Enum, StrEnum

from typechat import Failure, Success, TypeChatValidator, python_type_to_typescript_schema


class Status(Enum):
    PENDING = "in progress"
    WAITING = "in progress"
    COMPLETE = 'marked "done"'


class Channel(StrEnum):
    EMAIL = "email"
    CHAT = "chat"


@dataclass
class Ticket:
    status: Status
    history: list[Status]
    channel: Channel | None


def test_string_enum_declarations() -> None:
    schema = python_type_to_typescript_schema(Ticket)
    assert schema.errors == []
    text = schema.typescript_schema_str
    assert text.count("type Status =") == 1
    assert r'type Status = "in progress" | "marked \"done\""' in text
    assert 'type Channel = "email" | "chat"' in text
    assert "status: Status;" in text
    assert "history: Status[];" in text
    assert "channel: Channel | null;" in text


def test_string_enum_wire_values() -> None:
    validator = TypeChatValidator(Ticket)
    payload = {"status": "in progress", "history": ['marked "done"'], "channel": "email"}
    result = validator.validate_object(payload)
    assert isinstance(result, Success)
    assert result.value.status is Status.PENDING
    assert result.value.history == [Status.COMPLETE]
    assert result.value.channel is Channel.EMAIL
    assert isinstance(validator.validate_object({**payload, "status": "PENDING"}), Failure)


def test_string_enum_at_root() -> None:
    schema = python_type_to_typescript_schema(Channel)
    assert schema.errors == []
    assert schema.typescript_type_reference == "Channel"
    assert schema.typescript_schema_str.strip() == 'type Channel = "email" | "chat"'


def test_invalid_enum_name_reports_conversion_error() -> None:
    invalid = Enum("Bad-Name", {"OPEN": "open"})
    result = python_type_to_typescript_schema(invalid)
    assert any("Invalid TypeScript type name 'Bad-Name'" in error for error in result.errors)


def test_unsupported_enums_do_not_advertise_partial_unions() -> None:
    class Mixed(Enum):
        TEXT = "text"
        NUMBER = 2

    class Empty(Enum):
        pass

    for cls in (Mixed, Empty):
        schema = python_type_to_typescript_schema(cls)
        assert schema.errors
        assert "type " not in schema.typescript_schema_str
