# -*- coding: utf-8 -*-
"""读表：**唯一**知道"用什么引擎打开文件"的地方。

以前三套读法各写一遍：`pd.read_excel`、`pd.read_excel(dtype=str)`、polars/fastexcel。
引擎选择其实是纯工程细节，跟业务无关，放在这里之后功能层只会拿到 DataFrame。

| 后缀 | 引擎 | 为什么 |
|---|---|---|
| .xlsx/.xlsm/.xlsb/.ods | **calamine**（Rust） | 实测 64,255 行 openpyxl 10.3s → calamine 2.5s |
| .xls | calamine | openpyxl 根本不支持 .xls |
| .csv/.txt/.tsv | pandas + 编码回退 | 国内财务软件常导 GBK |
| .parquet | pyarrow | job 内部复用，不重新解析原件 |

calamine 缺装或解析失败 → 自动回退 openpyxl；两个都失败才抛错，报错里带两个引擎的原始信息。

**表头不一定在第一行**：银行流水常见「标题行 → 账号行 → 空行 → 列名」。传
`auto_header=True` 时先按无表头读进来，用 `journal_io.header` 给前 30 行打分，
再从那一行切表头——只读一遍文件。探测没把握时退回第 0 行（和以前一样），
并把 `confident=False` 交给上层提示人工确认。
"""

from __future__ import annotations

import io
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, Optional, Tuple, Union

import pandas as pd

from .header import SCAN_ROWS, detect_header_block

Source = Union[str, Path, bytes, BinaryIO]

EXCEL_SUFFIXES = {".xlsx", ".xlsm", ".xlsb", ".ods", ".xls"}
CSV_SUFFIXES = {".csv", ".txt", ".tsv"}
CSV_ENCODINGS = ("utf-8-sig", "utf-8", "gb18030")


def suffix_of(source: Source, filename: str = "") -> str:
    name = filename or getattr(source, "name", "") or ""
    if not name and isinstance(source, (str, Path)):
        name = str(source)
    return Path(str(name)).suffix.lower()


@dataclass
class FrameMeta:
    """读表时顺带知道的事（表头在哪一行、用的是哪张 sheet）。"""
    sheet: str = ""
    header_row: int = 0
    header_rows: int = 1
    confident: bool = True
    engine: str = ""
    # 表头**上方**那段（标题 / 账号 / 户名 / 期间）。银行流水常把本方账号写在
    # 这里而不是列里，认列之后要能回来找它。只留表头行之前的那几行。
    preamble: List[List[Any]] = field(default_factory=list)


# ── 表头切分 ────────────────────────────────────────────────────────────────

def header_names(rows: Sequence[Sequence[Any]]) -> List[str]:
    """表头行 → 列名。多行表头同一列自上而下拼接（「金额/借方」）。

    合并单元格在只读模式里只有左上角有值、其余是空，所以拼接前把空位跳过；
    两行写同一个词（如两行都叫「金额」）只留一个，避免出现「金额/金额」。
    """
    rows = list(rows) or [[]]
    width = max(len(row) for row in rows)
    names: List[str] = []
    for index in range(width):
        parts: List[str] = []
        for row in rows:
            value = row[index] if index < len(row) else None
            text = "" if value is None else str(value).strip()
            if not text or text.lower() in ("nan", "none"):
                continue
            if not parts or parts[-1] != text:
                parts.append(text)
        names.append("/".join(parts) if parts else f"列{index + 1}")

    seen: Dict[str, int] = {}
    uniqued: List[str] = []
    for text in names:
        if text in seen:
            seen[text] += 1
            text = f"{text}.{seen[text]}"
        else:
            seen[text] = 0
        uniqued.append(text)
    return uniqued


def _header_names(row: pd.Series) -> List[str]:
    """单行表头 → 列名（重名加 .1 后缀，空格子给占位）。

    不能直接把 header 行列表赋给 `df.columns`：重名列会让 `df[col]` 变成
    DataFrame，后面每一处取列都炸；pandas 自己读的时候是会把重名加后缀的，
    这里手工切表头就得把这件事一起做了。
    """
    return header_names([row.tolist()])


def _apply_header(df: pd.DataFrame, header_row: int, header_rows: int = 1) -> pd.DataFrame:
    """把第 `header_row` 行（起）的表头切成列名，返回它下面的数据。"""
    if df.empty or header_row < 0 or header_row >= len(df):
        return df
    width = max(int(header_rows), 1)
    head = df.iloc[header_row:header_row + width]
    body = df.iloc[header_row + width:].reset_index(drop=True)
    body.columns = header_names(head.values.tolist())
    return body


def _frame_head(df: pd.DataFrame) -> List[List[Any]]:
    return df.head(SCAN_ROWS).values.tolist()


def _preamble_rows(df: pd.DataFrame, index: int) -> List[List[Any]]:
    """表头行之前的那几行（原样，NaN 转 None）。

    账号行 / 户名行都在这里。只取表头之前，不把表头行本身算进来——
    表头是列名，不是账号信息。
    """
    if index <= 0 or df.empty:
        return []
    rows: List[List[Any]] = []
    for row in df.iloc[:index].values.tolist():
        cells: List[Any] = []
        for value in row:
            try:
                cells.append(None if pd.isna(value) else value)
            except (TypeError, ValueError):
                cells.append(value)
        rows.append(cells)
    return rows


# ── CSV ─────────────────────────────────────────────────────────────────────

def _decode_csv(source: Source) -> str:
    if isinstance(source, bytes):
        raw = source
    elif isinstance(source, (str, Path)):
        raw = Path(source).read_bytes()
    else:
        pos = getattr(source, "seek", None)     # 同一 stream 不能被第一个编码吃掉
        if callable(pos):
            try:
                source.seek(0)
            except Exception:
                pass
        raw = source.read()

    last: Exception | None = None
    for enc in CSV_ENCODINGS:
        try:
            return raw.decode(enc)
        except UnicodeDecodeError as e:
            last = e
            continue
    raise ValueError(f"无法识别 CSV 编码（已试 {', '.join(CSV_ENCODINGS)}）：{last}")


def _read_csv(source: Source, *, header_row: Optional[int] = None,
              auto_header: bool = False, header_rows: int = 1,
              words=None, nrows: Optional[int] = None) -> Tuple[pd.DataFrame, FrameMeta]:
    """按编码回退读 csv；分隔符让 pandas 自己嗅探。

    **一律 `dtype=str`**：csv 里没有类型信息，让 pandas 推断的代价是凭证号
    `0001` 变成 `1`、日期变成 `2025/1/20` 这种不可逆的变形。要算数字走
    `Journal.money()`（它自己去千分位转 float），要日期走 `Journal.dates()`。
    """
    text = _decode_csv(source)
    manual = auto_header or header_row is not None
    header = None if manual else 0

    def parse(target_header):
        try:
            return pd.read_csv(io.StringIO(text), sep=None, engine="python",
                               dtype=str, header=target_header, nrows=nrows)
        except Exception:
            # sep=None 在大文件上偏慢，也确实有嗅探不动的时候
            return pd.read_csv(io.StringIO(text), dtype=str, header=target_header,
                               nrows=nrows)

    df = parse(header)
    meta = FrameMeta(engine="csv")
    if manual:
        index = header_row if header_row is not None else 0
        detected_rows = max(int(header_rows), 1)
        if header_row is None and auto_header:
            index, inferred_rows, meta.confident = detect_header_block(
                _frame_head(df), words or ())
            if detected_rows == 1:
                detected_rows = max(int(inferred_rows), 1)
        meta.header_row = int(index)
        meta.header_rows = detected_rows
        meta.preamble = _preamble_rows(df, int(index))
        df = _apply_header(df, index, meta.header_rows)
    return df, meta


# ── Excel ───────────────────────────────────────────────────────────────────

def _read_excel(source: Source, *, header, sheet, kwargs) -> Tuple[pd.DataFrame, str]:
    try:
        return pd.read_excel(source, engine="calamine", header=header,
                             sheet_name=sheet, **kwargs), "calamine"
    except ImportError as e:
        if suffix_of(source) == ".xls":
            raise ValueError(
                "读取 .xls 需要 python-calamine："
                "pip install python-calamine -i https://mirrors.aliyun.com/pypi/simple/"
            ) from e
        # 没装 calamine：直接走 openpyxl
        return pd.read_excel(source, engine="openpyxl", header=header,
                             sheet_name=sheet, **kwargs), "openpyxl"
    except Exception as fast_err:
        # 回退 openpyxl：calamine 对合并单元格/加密/超链接表更挑剔
        if isinstance(source, (io.BytesIO, io.BufferedReader)) or hasattr(source, "seek"):
            try:
                source.seek(0)
            except Exception:
                pass
        try:
            return pd.read_excel(source, engine="openpyxl", header=header,
                                 sheet_name=sheet, **kwargs), "openpyxl"
        except Exception as slow_err:
            raise ValueError(
                f"读取失败。calamine: {type(fast_err).__name__} {fast_err}；"
                f"openpyxl: {type(slow_err).__name__} {slow_err}"
            ) from slow_err


def sheet_names(source: Source, filename: str = "") -> List[str]:
    """工作簿里有哪些 sheet。不是 Excel 就没得选，返回空。"""
    suffix = suffix_of(source, filename)
    if suffix and suffix not in EXCEL_SUFFIXES:
        return []
    for engine in ("calamine", "openpyxl"):
        try:
            book = pd.ExcelFile(source, engine=engine)
            names = list(book.sheet_names)
            book.close()
            return names
        except Exception:
            if isinstance(source, (io.BytesIO, io.BufferedReader)) or hasattr(source, "seek"):
                try:
                    source.seek(0)
                except Exception:
                    pass
            continue
    return []


# ── 对外入口 ────────────────────────────────────────────────────────────────

def read_frame_meta(source: Source, filename: str = "", *, sheet=None,
                    header_row: Optional[int] = None, header_rows: int = 1,
                    auto_header: bool = False,
                    words=None,
                    nrows: Optional[int] = None,
                    **kwargs: Any) -> Tuple[pd.DataFrame, str, FrameMeta]:
    """读成 (df, 引擎名, 读表元信息)。

    Args:
        sheet: sheet 名或序号；不给就第一张
        header_row: 表头所在行（0 基）。给了就不探测
        header_rows: 表头占几行（双层表头给 2）
        auto_header: 没给 header_row 时，用 `words` 猜表头行（银行流水用）
        words: 表头词表（`journal_io.header.BANK_WORDS` / 字段别名）
        nrows: 最多读多少行（试读采样用；从文件头数起，包含表头行上面的标题区）
    """
    if "sheet_name" in kwargs:                  # 老调用方：sheet_name=...
        if sheet is None:
            sheet = kwargs.pop("sheet_name")
        else:
            kwargs.pop("sheet_name")

    suffix = suffix_of(source, filename)
    sheet_index = sheet if sheet not in (None, "") else 0

    if suffix == ".parquet":
        return pd.read_parquet(source), "parquet", FrameMeta(sheet=str(sheet or ""))

    if suffix in CSV_SUFFIXES:
        df, meta = _read_csv(source, header_row=header_row, header_rows=header_rows,
                             auto_header=auto_header, words=words, nrows=nrows)
        return df, meta.engine, meta

    if suffix and suffix not in EXCEL_SUFFIXES:
        # 后缀被改过：先按 csv 试，失败再按 excel
        try:
            df, meta = _read_csv(source, header_row=header_row,
                                 auto_header=auto_header, words=words, nrows=nrows)
            return df, meta.engine, meta
        except Exception:
            pass

    if isinstance(source, bytes):
        source = io.BytesIO(source)

    manual = auto_header or header_row is not None
    if nrows not in (None, ""):
        kwargs["nrows"] = int(nrows)
    df, engine = _read_excel(source, header=(None if manual else 0),
                             sheet=sheet_index, kwargs=kwargs)
    meta = FrameMeta(sheet=str(sheet) if sheet not in (None, "") else "",
                     engine=engine)
    if manual:
        index = header_row if header_row is not None else 0
        detected_rows = max(int(header_rows), 1)
        if header_row is None and auto_header:
            index, inferred_rows, meta.confident = detect_header_block(
                _frame_head(df), words or ())
            if detected_rows == 1:
                detected_rows = max(int(inferred_rows), 1)
        meta.header_row = int(index)
        meta.header_rows = detected_rows
        meta.preamble = _preamble_rows(df, int(index))
        df = _apply_header(df, index, meta.header_rows)
    return df, engine, meta


def read_frame(source: Source, filename: str = "",
               **kwargs: Any) -> Tuple[pd.DataFrame, str]:
    """读成 DataFrame，返回 (df, 实际用的引擎名)。

    Args:
        source: 路径 / bytes / 文件对象（Streamlit、FastAPI UploadFile 都行）
        filename: source 没有 .name 时用来判断后缀
        **kwargs: 透传 `read_frame_meta`（sheet / header_row / auto_header / words）
    """
    df, engine, _meta = read_frame_meta(source, filename, **kwargs)
    return df, engine
