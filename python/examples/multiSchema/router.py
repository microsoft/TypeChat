import json
from typing_extensions import Any, Callable, Awaitable, TypedDict, Annotated, Mapping, override
from typechat import Failure, TypeChatValidator, TypeChatLanguageModel, TypeChatJsonTranslator


class AgentInfo(TypedDict):
    name: str
    description: str
    handler: Callable[[str], Awaitable[Any]]


class TaskClassification(TypedDict):
    task_kind: Annotated[str, "Describe the kind of task to perform."]


class _RouterTranslator(TypeChatJsonTranslator[TaskClassification]):
    def __init__(self, model: TypeChatLanguageModel, agents: Mapping[str, AgentInfo]):
        super().__init__(model, TypeChatValidator(TaskClassification), TaskClassification)
        self._agents = agents

    @override
    def _create_system_prompt(self) -> str:
        classes = {name: agent["description"] for name, agent in self._agents.items()}
        return (
            super()._create_system_prompt()
            + f"\nClassify the user request using this table of registered agents:\n{json.dumps(classes, indent=2)}"
        )


class TextRequestRouter:
    _current_agents: dict[str, AgentInfo]

    def __init__(self, model: TypeChatLanguageModel):
        super().__init__()
        self._current_agents = {}
        self._translator = _RouterTranslator(model, self._current_agents)

    def register_agent(self, name: str, description: str, handler: Callable[[str], Awaitable[Any]]):
        agent = AgentInfo(name=name, description=description, handler=handler)
        self._current_agents[name] = agent

    async def route_request(self, line: str):
        result = await self._translator.translate(line)
        if isinstance(result, Failure):
            print("Translation Failed ❌")
            print(f"Context: {result.message}")
        else:
            result = result.value
            print("Translation Succeeded! ✅\n")
            print(f"The target class is {result['task_kind']}")
            target = self._current_agents[result["task_kind"]]
            await target.get("handler")(line)
