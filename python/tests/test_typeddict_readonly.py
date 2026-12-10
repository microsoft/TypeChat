from typing_extensions import NotRequired, ReadOnly, TypedDict

from typechat import python_type_to_typescript_schema


class Profile(TypedDict):
    id: ReadOnly[int]
    nickname: NotRequired[ReadOnly[str]]
    bio: ReadOnly[NotRequired[str]]


def test_readonly_typeddict_fields() -> None:
    result = python_type_to_typescript_schema(Profile)
    assert result.errors == []
    assert result.typescript_schema_str == (
        "interface Profile {\n"
        "    id: number;\n"
        "    nickname?: string;\n"
        "    bio?: string;\n"
        "}\n"
    )
