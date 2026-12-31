# TypeChat for Python changelog

This changelog follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and starts with changes since [0.3.0 on PyPI](https://pypi.org/project/typechat/0.3.0/).

> **Responses migration:** Source builds before [#551](https://github.com/microsoft/TypeChat/pull/551)
> ignored `temperature` for Responses. TypeChat 0.3.0 already sends explicit
> numeric values, including `0.0`, over HTTP and through configured clients.
> This can change sampling or cause a provider error. To keep the field out of
> Responses requests, omit the argument or pass `temperature=None`.

## Unreleased

### Added

- Prompt schemas support `ReadOnly` fields in `TypedDict` without changing
  whether the field is required. Runtime validation still requires a version of
  Pydantic that supports `ReadOnly`. [#561](https://github.com/microsoft/TypeChat/pull/561)

### Changed

- **Breaking:** To avoid sending blank credentials, `create_language_model`
  treats empty or whitespace-only settings as unset. An empty `OPENAI_API_KEY`
  previously selected OpenAI but can now select Azure OpenAI if configured.
  If your application requires OpenAI, check for a nonblank key before calling
  the factory. [#602](https://github.com/microsoft/TypeChat/pull/602)
- **Breaking:** `process_requests` now strips file line endings to match
  interactive input. If your callback concatenates requests, supply your own
  separator. Blank interactive input and bare `#` lines in files are skipped.
  [#606](https://github.com/microsoft/TypeChat/pull/606)
- Built-in HTTP models honor `Retry-After` in seconds or as an HTTP date on
  retryable errors. Each delay is capped at `retry_pause_seconds * max_retry_attempts`.
  [#607](https://github.com/microsoft/TypeChat/pull/607), [#617](https://github.com/microsoft/TypeChat/pull/617)

### Fixed

- Dataclass prompts omit computed `init=False` fields without a default or
  default factory and use the field selected by `@dataclass` under multiple
  inheritance. [#564](https://github.com/microsoft/TypeChat/pull/564),
  [#567](https://github.com/microsoft/TypeChat/pull/567), [#557](https://github.com/microsoft/TypeChat/pull/557)
- JSON numbers that overflow to infinity, such as `1e400`, now use the existing
  repair attempt instead of reaching validation. [#571](https://github.com/microsoft/TypeChat/pull/571)
- Empty Chat Completions `choices` and excessively nested Responses JSON now
  return `Failure` without repeating the HTTP request.
  [#578](https://github.com/microsoft/TypeChat/pull/578), [#582](https://github.com/microsoft/TypeChat/pull/582)
