from typing import Callable, Awaitable

async def process_requests(interactive_prompt: str, input_file_name: str | None, process_request: Callable[[str], Awaitable[None]]):
    """
    A request processor for interactive input or input from a text file. If an input file name is specified,
    the callback function is invoked for each line in file. Otherwise, the callback function is invoked for
    each line of interactive input until the user types "quit" or "exit".
    
    Args:
        interactive_prompt: Prompt to present to user.
        input_file_name: Input text file name, if any.
        process_request: Async callback function that is invoked for each interactive input or each line in text file.
    """
    if input_file_name is not None:
        with open(input_file_name, "r", encoding="utf-8") as file:
            for line_number, raw_line in enumerate(file):
                line = raw_line.rstrip("\n")
                if line_number == 0:
                    # Drop a byte order mark at the start of the file, so a first line such as "# ..." is
                    # still read as a comment. Reading as utf-8 rather than utf-8-sig keeps a file cut off
                    # inside the BOM (b"\xef" or b"\xef\xbb") an error instead of an empty run.
                    line = line.removeprefix("\ufeff")
                if not line.rstrip() or line == "#" or line.startswith("# "):
                    continue
                print(interactive_prompt + line)
                await process_request(line)
    else:
        try:
            # Use readline to enable input editing and history
            import readline  # type: ignore # noqa: F401
        except ImportError:
            pass
        while True:
            try:
                line = input(interactive_prompt)
            except EOFError:
                print("\n")
                break
            if line.lower().strip() in ("quit", "exit"):
                break
            elif line.strip():
                await process_request(line)
