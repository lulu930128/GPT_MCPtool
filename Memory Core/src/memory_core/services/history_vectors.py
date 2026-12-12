"""Optional local word-vector retrieval. No network, executable model or personal text cache."""

import json
import math
from functools import lru_cache
from pathlib import Path

from memory_core.errors import OperationError

Vector = tuple[float, ...]


def normalize(values: Vector) -> Vector:
    norm = math.hypot(*values)
    if norm == 0 or not math.isfinite(norm):
        return ()
    return tuple(v / norm for v in values)


class Vocabulary:
    def __init__(self, data: dict[str, list[float]]) -> None:
        if not isinstance(data, dict) or not data:
            raise ValueError("Empty vocabulary")
        self.words: dict[str, Vector] = {}
        self.lengths: set[int] = set()
        dimension = 0
        for word, values in data.items():
            if (
                not isinstance(values, list)
                or not 2 <= len(values) <= 1024
                or not 1 <= len(word) <= 32
            ):
                raise ValueError("Invalid entry")
            key = word.casefold()
            vector = normalize(tuple(float(v) for v in values))
            dimension = dimension or len(vector)
            if not vector or len(vector) != dimension or key in self.words:
                raise ValueError("Inconsistent vocabulary")
            self.words[key] = vector
            self.lengths.add(len(key))

    def encode(self, text: str) -> Vector:
        text = text[:2000].casefold()
        lengths = sorted(self.lengths, reverse=True)
        terms = []
        i = 0
        while i < len(text):
            for length in lengths:
                if i + length <= len(text) and (word := self.words.get(text[i : i + length])):
                    terms.append(word)
                    i += length
                    break
            else:
                i += 1
        return normalize(tuple(map(sum, zip(*terms, strict=True)))) if terms else ()

    def similarity(self, query: Vector, document: str) -> float:
        other = self.encode(document)
        if not query or not other:
            return 0.0
        score = math.sumprod(query, other)
        return round(score, 4) if score >= 0.76 else 0.0


@lru_cache(maxsize=1)
def _load(path: Path, mtime: int) -> Vocabulary:
    return Vocabulary(json.loads(path.read_text(encoding="utf-8-sig")))


def vocabulary(path: Path | None) -> Vocabulary | None:
    if path is None:
        return None
    try:
        info = path.stat()
        if info.st_size > 32 * 1024 * 1024:
            raise ValueError("Vocabulary too large")
        return _load(path, info.st_mtime_ns)
    except (ValueError, TypeError, OSError, OverflowError) as exc:
        raise OperationError("Local history vocabulary unavailable or invalid") from exc
