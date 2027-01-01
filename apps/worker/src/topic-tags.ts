// Keep predictions separate from editable tags. Restrict by asset or tag before
// expanding folder scopes so the viewer never needs to scan all suggestions.
export function topicTags(by: "asset" | "tag") {
	return `WITH RECURSIVE
	bound AS (SELECT id, name, tag, folders, auto_threshold FROM smart_sets WHERE ${by === "tag" ? "tag = ?" : "tag IS NOT NULL"}),
	scope(set_id, folder_id) AS (
		SELECT b.id, f.id FROM bound b JOIN json_each(b.folders) j JOIN folders f ON f.id = j.value
		UNION SELECT s.set_id, f.id FROM scope s JOIN folders f ON f.parent_id = s.folder_id
	),
	hits AS (
		SELECT b.*, e.asset_id, 1 AS confirmed FROM bound b JOIN smart_set_examples e ON e.set_id = b.id
		WHERE e.label = 1 ${by === "asset" ? "AND e.asset_id = ?" : ""}
		UNION ALL
		SELECT b.*, g.asset_id, 0 FROM bound b JOIN smart_set_suggestions g ON g.set_id = b.id
		WHERE g.score >= b.auto_threshold ${by === "asset" ? "AND g.asset_id = ?" : ""}
		AND NOT EXISTS (SELECT 1 FROM smart_set_examples e WHERE e.set_id = g.set_id AND e.asset_id = g.asset_id)
	)
	SELECT h.asset_id, h.id, h.name, h.tag, h.confirmed FROM hits h JOIN assets a ON a.id = h.asset_id
	WHERE a.status = 'ready' AND a.deleted_at IS NULL AND (h.folders IS NULL OR EXISTS (
		SELECT 1 FROM scope s WHERE s.set_id = h.id AND s.folder_id = a.folder_id
	))`;
}
