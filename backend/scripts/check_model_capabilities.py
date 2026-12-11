"""Opt-in live verification; prints no credentials or provider exception bodies.

Run from backend: .venv/Scripts/python.exe scripts/check_model_capabilities.py
Use --model MODEL_ID to probe a particular provider model without changing .env.
"""

import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import LLMConfigurationError, load_llm_settings
from app.llm_service import LLMCallError, LLMService, create_chat_model
from app.tool_capabilities import probe_tool_calling
from langchain_core.messages import HumanMessage


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model")
    args = parser.parse_args()
    try:
        settings = load_llm_settings()
        if args.model:
            settings.model = args.model
        service = LLMService(create_chat_model(settings), settings.timeout_seconds)
        text = await service.ainvoke_text([HumanMessage(content="请用中文简短回复：连接正常。")])
        capability = await probe_tool_calling(service)
        print(json.dumps({"model": settings.model, "chat": "ok", "answer": text[:100], "tool_calling": capability.model_dump()}, ensure_ascii=False))
        return 0
    except (LLMConfigurationError, LLMCallError) as exc:
        print(json.dumps({"status": "failed", "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
