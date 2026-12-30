"""Structured visual annotations; a user-provided vocabulary stays local."""
import json
from pathlib import Path


def load_tags(path):
    tags = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(tags, list) or not tags or len(tags) > 100 or any(
        not isinstance(tag, str) or not tag.strip() or tag != tag.strip() or len(tag) > 64
        for tag in tags
    ):
        raise ValueError("词表必须是 1–100 个非空标签组成的 JSON 字符串数组")
    return list(dict.fromkeys(tags))


def annotation_schema(tags):
    fields = {tag: {"type": "boolean"} for tag in tags}
    return {
        "type": "object",
        "properties": {
            "description": {"type": "string"},
            "tags": {"type": "object", "properties": fields, "required": tags,
                     "additionalProperties": False},
        },
        "required": ["description", "tags"],
        "additionalProperties": False,
    }


def annotation_prompt(path, extra, tags):
    checks = ""
    if "全裸" in tags:
        checks += "全裸须能确认躯干及下身均未着衣，仅拍摄脚、腿或其他局部时不能标全裸。"
    if {"外阴", "肛门"}.intersection(tags):
        checks += "外阴和肛门只在能辨认具体解剖结构时判真，衣物覆盖、模糊、仅见臀沟或轮廓均判假。"
    return (
        "你是私人相册的图片标注助手。仅依据可见画面，用客观、中性的中文描述主要人物、"
        "服饰、物体、动作、场景和可见文字。不要推断被遮挡的内容、身份或年龄。"
        + (f"文件夹路径：{path}，仅作主题背景参考。" if path else "")
        + (f"描述补充要求：{extra}。" if extra else "")
        + "仅输出 JSON。description 是中文描述，tags 为逐项判断的对象。画面清晰可见填 true，未见或不确定填 false。"
        + checks + "词表：" + json.dumps(tags, ensure_ascii=False)
    )


def parse_annotation(text, tags):
    result = json.loads(text)
    if not isinstance(result, dict) or set(result) != set(annotation_schema(tags)["required"]):
        raise ValueError("模型未返回合法的描述/标签 JSON 对象")
    description = result["description"]
    selected = result["tags"]
    if not isinstance(description, str) or not description.strip() or len(description.strip()) > 2000:
        raise ValueError("模型描述为空、类型错误或超长")
    if (not isinstance(selected, dict) or set(selected) != set(tags)
            or any(type(value) is not bool for value in selected.values())):
        raise ValueError("必须为每个标签返回布尔值")
    matches = {tag for tag, visible in selected.items() if visible}
    missing = [name for name in ("外阴", "肛门") if name in matches and name not in description]
    if missing:
        description = description.rstrip("。 ") + "。可见" + "、".join(missing) + "。"
        if len(description) > 2000:
            raise ValueError("补充部位后描述超长")
    if matches.intersection({"内衣", "比基尼", "泳装", "短裙"}):
        matches.discard("全裸")
    return description.strip(), [tag for tag in tags if tag in matches]


def may_replace_description(current, previous, overwrite=False):
    """Only replace blank or provably unchanged AI-written descriptions by default."""
    return overwrite or not (current or "").strip() or (
        previous is not None and current == previous
    )
