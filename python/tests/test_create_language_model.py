"""
Tests for create_language_model's handling of environment variables.

These only inspect the constructed model, so no request is sent.
"""

import asyncio

import pytest
import typechat
from typechat._internal.model import HttpxLanguageModel

def test_openai_organization_is_sent_as_organization_header():
    model = typechat.create_language_model(
        {
            "OPENAI_MODEL": "gpt-4o",
            "OPENAI_API_KEY": "openai-secret",
            "OPENAI_ORGANIZATION": "org-123",
        }
    )
    assert model.headers["OpenAI-Organization"] == "org-123"


def test_openai_org_is_still_sent_as_organization_header():
    model = typechat.create_language_model(
        {
            "OPENAI_MODEL": "gpt-4o",
            "OPENAI_API_KEY": "openai-secret",
            "OPENAI_ORG": "org-legacy",
        }
    )
    assert model.headers["OpenAI-Organization"] == "org-legacy"


def test_openai_organization_takes_precedence_over_openai_org():
    model = typechat.create_language_model(
        {
            "OPENAI_MODEL": "gpt-4o",
            "OPENAI_API_KEY": "openai-secret",
            "OPENAI_ORGANIZATION": "org-123",
            "OPENAI_ORG": "org-legacy",
        }
    )
    assert model.headers["OpenAI-Organization"] == "org-123"


def test_azure_positional_api_key_arguments_keep_legacy_headers():
    model = typechat.create_azure_openai_language_model("azure-test-key", "https://example.invalid/chat/completions")
    assert model.headers == {
        "Authorization": "Bearer azure-test-key",
        "api-key": "azure-test-key",
    }
    assert model.default_params == {}


def test_azure_keyword_api_key_arguments_keep_legacy_headers():
    model = typechat.create_azure_openai_language_model(
        api_key="azure-test-key",
        endpoint="https://example.invalid/chat/completions",
    )
    assert model.headers["api-key"] == "azure-test-key"
    assert model.headers["Authorization"] == "Bearer azure-test-key"


def test_azure_environment_factory_does_not_interpret_identity_as_a_provider():
    model = typechat.create_language_model({
        "AZURE_OPENAI_API_KEY": "identity",
        "AZURE_OPENAI_ENDPOINT": "https://example.invalid/chat/completions",
    })
    assert model.headers["api-key"] == "identity"
    assert model.headers["Authorization"] == "Bearer identity"


def test_openai_environment_configuration_still_takes_precedence_over_azure():
    model = typechat.create_language_model({
        "OPENAI_API_KEY": "openai-test-key",
        "OPENAI_MODEL": "gpt-test",
        "AZURE_OPENAI_API_KEY": "azure-test-key",
        "AZURE_OPENAI_ENDPOINT": "https://example.invalid/chat/completions",
    })
    assert model.url == "https://api.openai.com/v1/chat/completions"
    assert model.default_params == {"model": "gpt-test"}
    assert model.headers["Authorization"] == "Bearer openai-test-key"
    assert "api-key" not in model.headers


def test_azure_rejects_ambiguous_authentication():
    with pytest.raises(ValueError, match="not both"):
        typechat.create_azure_openai_language_model(
            "azure-test-key",
            "https://example.invalid/chat/completions",
            token_provider=lambda: "token",
        )


def test_azure_requires_authentication():
    with pytest.raises(ValueError, match="API key or a token provider"):
        typechat.create_azure_openai_language_model(None, "https://example.invalid/chat/completions")


@pytest.mark.parametrize("kind", ["direct", "openai", "azure-key", "azure-token", "env-openai", "env-azure"])
@pytest.mark.parametrize("temperature", [0.0, 1.0, None])
def test_http_factories_forward_optional_temperature(kind: str, temperature: float | None):
    endpoint = "https://example.invalid/chat/completions"
    if kind == "direct":
        model = HttpxLanguageModel(endpoint, {}, {}, temperature=temperature)
    elif kind == "openai":
        model = typechat.create_openai_language_model("test-key", "test-model", temperature=temperature)
    elif kind == "azure-key":
        model = typechat.create_azure_openai_language_model("test-key", endpoint, temperature=temperature)
    elif kind == "azure-token":
        model = typechat.create_azure_openai_language_model(
            None, endpoint, token_provider=lambda: "test-token", temperature=temperature,
        )
    elif kind == "env-openai":
        model = typechat.create_language_model(
            {"OPENAI_API_KEY": "test-key", "OPENAI_MODEL": "test-model"}, temperature=temperature,
        )
    elif kind == "env-azure":
        model = typechat.create_language_model(
            {"AZURE_OPENAI_API_KEY": "test-key", "AZURE_OPENAI_ENDPOINT": endpoint}, temperature=temperature,
        )
    else:
        pytest.fail("Unexpected factory case.")
    assert model.temperature == temperature
    asyncio.run(model.__aexit__(None, None, None))


@pytest.mark.parametrize("kind", ["direct", "openai", "azure-key", "azure-token", "env-openai", "env-azure"])
@pytest.mark.parametrize("use_responses_api", [False, True])
def test_unspecified_temperature_preserves_each_api_default(kind: str, use_responses_api: bool):
    endpoint = "https://example.invalid/opaque"
    if kind == "direct":
        model = HttpxLanguageModel(endpoint, {}, {"model": "model"}, use_responses_api=use_responses_api)
    elif kind == "openai":
        model = typechat.create_openai_language_model(
            "key", "model", endpoint, use_responses_api=use_responses_api,
        )
    elif kind in ("azure-key", "azure-token"):
        model = typechat.create_azure_openai_language_model(
            None if kind == "azure-token" else "key", endpoint, model="model",
            token_provider=(lambda: "token") if kind == "azure-token" else None,
            use_responses_api=use_responses_api,
        )
    elif kind in ("env-openai", "env-azure"):
        settings: dict[str, str | None] = (
            {"OPENAI_API_KEY": "key", "OPENAI_ENDPOINT": endpoint, "OPENAI_MODEL": "model"}
            if kind == "env-openai" else
            {"AZURE_OPENAI_API_KEY": "key", "AZURE_OPENAI_ENDPOINT": endpoint}
        )
        model = typechat.create_language_model(settings, model="model", use_responses_api=use_responses_api)
    else:
        pytest.fail("Unexpected factory case.")
    assert model.temperature == (None if use_responses_api else 0.0)
    asyncio.run(model.__aexit__(None, None, None))


@pytest.mark.parametrize("use_responses_api", [False, True])
@pytest.mark.parametrize("temperature", [float("nan"), float("inf"), -float("inf"), True])
def test_http_factories_reject_invalid_temperature(use_responses_api: bool, temperature: float):
    with pytest.raises(ValueError, match="Temperature must be a finite number or None"):
        typechat.create_openai_language_model(
            "key", "model", "https://example.invalid/opaque",
            use_responses_api=use_responses_api, temperature=temperature,
        )


# Empty, space-only and tab-only values are all treated as unset.
BLANK_VALUES = pytest.mark.parametrize("blank", ["", " ", "\t"], ids=["empty", "space", "tab"])
AZURE_ENDPOINT = "https://example.invalid/chat/completions"


@BLANK_VALUES
def test_blank_openai_api_key_falls_back_to_azure(blank: str):
    model = typechat.create_language_model({
        "OPENAI_API_KEY": blank,
        "OPENAI_MODEL": "gpt-test",
        "AZURE_OPENAI_API_KEY": "azure-test-key",
        "AZURE_OPENAI_ENDPOINT": AZURE_ENDPOINT,
    })
    assert model.url == AZURE_ENDPOINT
    assert model.headers["api-key"] == "azure-test-key"


@BLANK_VALUES
@pytest.mark.parametrize("keys", [("OPENAI_API_KEY",), ("AZURE_OPENAI_API_KEY",), ("OPENAI_API_KEY", "AZURE_OPENAI_API_KEY")],
                         ids=["openai-key", "azure-key", "both-keys"])
def test_blank_api_keys_are_treated_as_unset(blank: str, keys: tuple[str, ...]):
    vals: dict[str, str | None] = {"OPENAI_MODEL": "gpt-test", "AZURE_OPENAI_ENDPOINT": AZURE_ENDPOINT}
    vals.update(dict.fromkeys(keys, blank))
    with pytest.raises(ValueError, match="Missing environment variables for OPENAI_API_KEY or AZURE_OPENAI_API_KEY"):
        typechat.create_language_model(vals)


@BLANK_VALUES
@pytest.mark.parametrize(
    "vals, name",
    [
        ({"OPENAI_API_KEY": "openai-test-key"}, "OPENAI_MODEL"),
        ({"AZURE_OPENAI_API_KEY": "azure-test-key"}, "AZURE_OPENAI_ENDPOINT"),
    ],
    ids=["openai-model", "azure-endpoint"],
)
def test_blank_required_variables_are_reported_as_missing(blank: str, vals: dict[str, str | None], name: str):
    with pytest.raises(ValueError, match=f"Missing environment variable {name}\\."):
        typechat.create_language_model({**vals, name: blank})


@BLANK_VALUES
def test_blank_openai_endpoint_and_organization_use_their_defaults(blank: str):
    model = typechat.create_language_model({
        "OPENAI_API_KEY": "openai-test-key",
        "OPENAI_MODEL": "gpt-test",
        "OPENAI_ENDPOINT": blank,
        "OPENAI_ORGANIZATION": blank,
    })
    assert model.url == "https://api.openai.com/v1/chat/completions"
    assert model.headers["OpenAI-Organization"] == ""


@BLANK_VALUES
def test_blank_openai_organization_falls_back_to_openai_org(blank: str):
    model = typechat.create_language_model({
        "OPENAI_API_KEY": "openai-test-key",
        "OPENAI_MODEL": "gpt-test",
        "OPENAI_ORGANIZATION": blank,
        "OPENAI_ORG": "org-legacy",
    })
    assert model.headers["OpenAI-Organization"] == "org-legacy"


def test_nonblank_values_are_used_as_given():
    model = typechat.create_language_model({"OPENAI_API_KEY": "openai-test-key", "OPENAI_MODEL": " gpt-test "})
    assert model.default_params == {"model": " gpt-test "}


@BLANK_VALUES
def test_explicit_model_still_overrides_a_blank_openai_model(blank: str):
    model = typechat.create_language_model({"OPENAI_API_KEY": "openai-test-key", "OPENAI_MODEL": blank}, model="gpt-test")
    assert model.default_params == {"model": "gpt-test"}
