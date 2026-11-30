import asyncio
import sys
import tkinter as tk

from dotenv import dotenv_values
from typing_extensions import override

import schema
from render import render_drawing

from typechat import (
    Success,
    Failure,
    PromptSection,
    TypeChatJsonTranslator,
    TypeChatValidator,
    create_language_model,
    process_requests,
)


class DrawingTranslator(TypeChatJsonTranslator[schema.Drawing]):
    @override
    def _create_system_prompt(self) -> str:
        return super()._create_system_prompt() + "\nReturn the complete drawing, applying all drawing requests in order."


async def main(file_path: str | None):
    env_vals = dotenv_values()
    model = create_language_model(env_vals)
    validator = TypeChatValidator(schema.Drawing)
    translator = DrawingTranslator(model, validator, schema.Drawing)

    window = tk.Tk()
    window.title("Click to continue...")
    canvas = tk.Canvas(window, width=800, height=600, bg="white", highlightthickness=0)
    canvas.pack(padx=10, pady=10)
    canvas.bind("<Button-1>", lambda event: window.quit())

    history: list[PromptSection] = []

    async def request_handler(request: str):
        print("[Sending request...]")
        result: Success[schema.Drawing] | Failure = await translator.translate(request, prompt_preamble=history)
        history.append({"role": "user", "content": request})
        if isinstance(result, Failure):
            print("Failure:", result.message)
        else:
            value: schema.Drawing = result.value
            print(value)
            if any(isinstance(item, schema.UnknownText) for item in value.items):
                print("Unknown text detected. Please provide more context:")
                for item in value.items:
                    if isinstance(item, schema.UnknownText):
                        print(" ", item.text)

            canvas.delete("all")
            render_drawing(canvas, value)
            print("Click in drawing to continue...")
            window.mainloop()

    await process_requests("~> ", file_path, request_handler)


if __name__ == "__main__":
    file_path = sys.argv[1] if len(sys.argv) == 2 else None
    asyncio.run(main(file_path))
