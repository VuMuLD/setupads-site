import asyncio
import os

from google import genai
from google.genai import types

DEFAULT_GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.5-flash")
DEFAULT_FALLBACKS = "gemini-3-flash-preview,gemini-2.5-flash,gemini-flash-lite-latest"
FLASH_MODEL = os.getenv("GEMINI_FLASH_MODEL", "gemini-2.5-flash")
# Ngân sách suy nghĩ cho lượt Flash (chủ shop duyệt tối ưu token 02/12):
# đo thật — budget 512 cắt ~47% token/lượt Flash, nhanh ~5 lần, chất lượng
# câu trả lời giữ nguyên trên bộ test. Pro giữ suy nghĩ mặc định (lượt khó).
FLASH_THINKING_BUDGET = int(os.getenv("GEMINI_FLASH_THINKING_BUDGET", "512"))


class GeminiClient:
    """Gemini client với chuỗi não dự phòng: model chính lỗi (bị gỡ, hết quota
    riêng, lỗi 5xx...) thì tự chuyển sang model dự phòng theo thứ tự, để bot
    không bao giờ chết đứng. Chỉ khi MỌI model đều lỗi mới trả chuỗi lỗi
    (tầng trên sẽ chặn bằng HTTP 502, không bao giờ gửi lỗi cho khách)."""

    def __init__(self, api_key: str, model_name: str | None = None):
        self.api_key = api_key
        self.model_name = model_name or os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL)
        fallback_raw = os.getenv("GEMINI_FALLBACK_MODELS", DEFAULT_FALLBACKS)
        self.fallback_models = [
            m.strip()
            for m in fallback_raw.split(",")
            if m.strip() and m.strip() != self.model_name
        ]
        self.configured = bool(api_key)
        self.client = genai.Client(api_key=api_key) if api_key else None

    async def _try_generate(self, model_name: str, prompt: str) -> str:
        config = None
        if model_name == FLASH_MODEL:
            config = types.GenerateContentConfig(
                thinking_config=types.ThinkingConfig(
                    thinking_budget=FLASH_THINKING_BUDGET
                )
            )
        response = await asyncio.wait_for(
            self.client.aio.models.generate_content(
                model=model_name, contents=prompt, config=config
            ),
            timeout=60,
        )
        text = (response.text or "").strip()
        if not text:
            raise RuntimeError("empty response")
        um = getattr(response, "usage_metadata", None)
        if um is not None:
            print(
                f"[usage] model={model_name} "
                f"in={getattr(um, 'prompt_token_count', 0)} "
                f"out={getattr(um, 'candidates_token_count', 0)} "
                f"total={getattr(um, 'total_token_count', 0)} "
                f"thoughts={getattr(um, 'thoughts_token_count', 0) or 0}",
                flush=True,
            )
        return text

    async def generate(self, prompt: str, primary: str | None = None) -> str:
        if not self.configured:
            return "Gemini API key chưa được cấu hình."
        head = primary or self.model_name
        chain = [head]
        for m in [*self.fallback_models, self.model_name]:
            if m and m not in chain:
                chain.append(m)
        last_error: Exception | None = None
        for idx, model_name in enumerate(chain):
            try:
                text = await self._try_generate(model_name, prompt)
                if idx > 0:
                    print(
                        f"[gemini] Não dự phòng '{model_name}' đã cứu 1 câu trả lời "
                        f"(não chính '{head}' đang lỗi)",
                        flush=True,
                    )
                return text
            except Exception as e:  # noqa: BLE001 — thử model tiếp theo trong chuỗi
                last_error = e
                print(
                    f"[gemini] Model '{model_name}' lỗi: {str(e)[:160]}",
                    flush=True,
                )
        return f"Lỗi Gemini: {str(last_error)}"
