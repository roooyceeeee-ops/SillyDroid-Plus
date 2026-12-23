package com.jm.sillydroid.core.model.starterpack

enum class StarterPackCategory(val key: String) {
    EXTENSION("extension"),
    REGEX("regex"),
    THEME("theme"),
    DEFAULTS("defaults");

    companion object {
        fun fromKey(raw: String): StarterPackCategory? {
            return entries.firstOrNull { it.key.equals(raw.trim(), ignoreCase = true) }
        }
    }
}

enum class StarterPackApplyMode {
    /** 仅补齐缺失项，不覆盖已有同名条目或用户修改。 */
    FILL_MISSING_ONLY,

    /** 覆盖更新所选内置项，但绝不删除或改动用户自建的其他配置/正则/主题。 */
    OVERWRITE_SELECTED
}

data class StarterPackItem(
    val id: String,
    val category: StarterPackCategory,
    val title: String,
    val description: String,
    val defaultEnabled: Boolean,
    val relativePath: String? = null,
    val targetFileName: String? = null,
    val folderName: String? = null,
    val installed: Boolean = false,
    val available: Boolean = true
)

data class StarterPackSnapshot(
    val packVersion: String,
    val title: String,
    val description: String,
    val items: List<StarterPackItem>,
    val settingsFileExists: Boolean
) {
    val isEmpty: Boolean
        get() = items.isEmpty()

    val missingRecommendedCount: Int
        get() = items.count { it.defaultEnabled && it.available && !it.installed }
}

data class StarterPackApplyResult(
    val appliedCount: Int,
    val skippedCount: Int,
    val failedItems: List<String>,
    val settingsModified: Boolean,
    val extensionsModified: Boolean,
    val themesModified: Boolean,
    val backupFilePath: String?
) {
    val anyModified: Boolean
        get() = settingsModified || extensionsModified || themesModified
}
