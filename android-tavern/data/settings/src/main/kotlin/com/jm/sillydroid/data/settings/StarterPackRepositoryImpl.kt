package com.jm.sillydroid.data.settings

import android.content.Context
import com.jm.sillydroid.core.model.starterpack.StarterPackApplyMode
import com.jm.sillydroid.core.model.starterpack.StarterPackApplyResult
import com.jm.sillydroid.core.model.starterpack.StarterPackCategory
import com.jm.sillydroid.core.model.starterpack.StarterPackItem
import com.jm.sillydroid.core.model.starterpack.StarterPackSnapshot
import com.jm.sillydroid.domain.starterpack.StarterPackRepository
import java.io.File
import java.io.IOException
import org.json.JSONArray
import org.json.JSONObject

/**
 * 内置预设包（Starter Pack）仓储实现：
 * - 从 bootstrap/starter-pack/manifest.json 读取内置正则、主题、默认配置与离线扩展清单；
 * - 写入 default-user/settings.json 前自动备份为 settings.json.sillydroid.bak 并原子替换；
 * - 严格按正则 ID 去重合并，绝不删除或改动用户自建配置。
 */
class StarterPackRepositoryImpl(
    private val starterPackRoot: File,
    private val bundledExtensionsRoot: File,
    private val serverDataDir: File
) : StarterPackRepository {

    constructor(context: Context) : this(
        starterPackRoot = File(context.applicationContext.filesDir, "android-tavern/bootstrap/starter-pack"),
        bundledExtensionsRoot = File(context.applicationContext.filesDir, "android-tavern/bootstrap/bundled-extensions"),
        serverDataDir = File(context.applicationContext.filesDir, "android-tavern/data/server")
    )

    companion object {
        private const val manifestFileName = "manifest.json"
        private const val firstBootMarkerFileName = ".sillydroid-starter-pack-applied.json"
        private const val defaultUserRelativePath = "data/default-user"
        private const val settingsFileName = "settings.json"
        private const val settingsBackupFileName = "settings.json.sillydroid.bak"
        private const val settingsTempFileName = "settings.json.sillydroid.tmp"
        private const val themesDirName = "themes"
        private const val extensionsDirName = "extensions"
    }

    private val defaultUserDir: File
        get() = File(serverDataDir, defaultUserRelativePath)

    private val settingsFile: File
        get() = File(defaultUserDir, settingsFileName)

    private val themesDir: File
        get() = File(defaultUserDir, themesDirName)

    private val globalExtensionsDir: File
        get() = File(serverDataDir, extensionsDirName)

    private val firstBootMarkerFile: File
        get() = File(serverDataDir, firstBootMarkerFileName)

    override fun loadSnapshot(): StarterPackSnapshot {
        val manifestFile = File(starterPackRoot, manifestFileName)
        if (!manifestFile.isFile) {
            return StarterPackSnapshot(
                packVersion = "",
                title = "SillyDroid 内置预设包",
                description = "当前构建未包含内置预设包资产。",
                items = emptyList(),
                settingsFileExists = settingsFile.isFile
            )
        }

        val manifestJson = runCatching { JSONObject(manifestFile.readText(Charsets.UTF_8)) }.getOrNull()
            ?: return StarterPackSnapshot(
                packVersion = "",
                title = "SillyDroid 内置预设包",
                description = "内置预设包清单解析失败。",
                items = emptyList(),
                settingsFileExists = settingsFile.isFile
            )

        val currentSettings = readSettingsOrNull()
        val installedRegexIds = extractRegexIds(currentSettings)
        val rawItems = manifestJson.optJSONArray("items") ?: JSONArray()
        val items = buildList {
            for (index in 0 until rawItems.length()) {
                val entry = rawItems.optJSONObject(index) ?: continue
                val id = entry.optString("id").trim()
                val category = StarterPackCategory.fromKey(entry.optString("category")) ?: continue
                val title = entry.optString("title").trim().ifBlank { id }
                val description = entry.optString("description").trim()
                if (id.isBlank()) continue

                val relativePath = entry.optString("relativePath").trim().ifBlank { null }
                val targetFileName = entry.optString("targetFileName").trim().ifBlank { null }
                val folderName = entry.optString("folderName").trim().ifBlank { null }
                val defaultEnabled = entry.optBoolean("defaultEnabled", false)

                val available = isItemAvailable(category, relativePath, folderName)
                val installed = isItemInstalled(
                    category = category,
                    id = id,
                    relativePath = relativePath,
                    targetFileName = targetFileName,
                    folderName = folderName,
                    currentSettings = currentSettings,
                    installedRegexIds = installedRegexIds
                )

                add(
                    StarterPackItem(
                        id = id,
                        category = category,
                        title = title,
                        description = description,
                        defaultEnabled = defaultEnabled,
                        relativePath = relativePath,
                        targetFileName = targetFileName,
                        folderName = folderName,
                        installed = installed,
                        available = available
                    )
                )
            }
        }

        return StarterPackSnapshot(
            packVersion = manifestJson.optString("packVersion").trim(),
            title = manifestJson.optString("title").trim().ifBlank { "SillyDroid 内置预设包" },
            description = manifestJson.optString("description").trim(),
            items = items,
            settingsFileExists = settingsFile.isFile
        )
    }

    override fun applySelection(
        selectedIds: Set<String>,
        mode: StarterPackApplyMode
    ): StarterPackApplyResult {
        val snapshot = loadSnapshot()
        val selectedItems = snapshot.items.filter { it.id in selectedIds }
        if (selectedItems.isEmpty()) {
            return StarterPackApplyResult(
                appliedCount = 0,
                skippedCount = 0,
                failedItems = emptyList(),
                settingsModified = false,
                extensionsModified = false,
                themesModified = false,
                backupFilePath = null
            )
        }

        var appliedCount = 0
        var skippedCount = 0
        val failedItems = mutableListOf<String>()
        var extensionsModified = false
        var themesModified = false
        var settingsModified = false
        var backupFilePath: String? = null

        // 1. 离线内置扩展
        selectedItems.filter { it.category == StarterPackCategory.EXTENSION }.forEach { item ->
            val folderName = item.folderName
            if (folderName.isNullOrBlank()) {
                failedItems += "${item.title}：缺少目录名"
                return@forEach
            }
            val sourceDir = File(bundledExtensionsRoot, folderName)
            if (!sourceDir.isDirectory || !File(sourceDir, "manifest.json").isFile) {
                failedItems += "${item.title}：APK 未包含该离线扩展资产"
                return@forEach
            }
            val targetDir = File(globalExtensionsDir, folderName)
            if (mode == StarterPackApplyMode.FILL_MISSING_ONLY && targetDir.isDirectory && File(targetDir, "manifest.json").isFile) {
                skippedCount++
                return@forEach
            }
            runCatching {
                globalExtensionsDir.mkdirs()
                copyDirectoryAtomically(sourceDir, targetDir)
                appliedCount++
                extensionsModified = true
            }.onFailure { error ->
                failedItems += "${item.title}：${error.message ?: "复制失败"}"
            }
        }

        // 2. SillyTavern 原生配色主题 JSON
        selectedItems.filter { it.category == StarterPackCategory.THEME }.forEach { item ->
            val relativePath = item.relativePath
            val targetName = item.targetFileName
            if (relativePath.isNullOrBlank() || targetName.isNullOrBlank()) {
                failedItems += "${item.title}：清单路径不完整"
                return@forEach
            }
            val sourceFile = File(starterPackRoot, relativePath)
            if (!sourceFile.isFile) {
                failedItems += "${item.title}：主题文件缺失"
                return@forEach
            }
            val targetFile = File(themesDir, targetName)
            if (mode == StarterPackApplyMode.FILL_MISSING_ONLY && targetFile.isFile) {
                skippedCount++
                return@forEach
            }
            runCatching {
                themesDir.mkdirs()
                sourceFile.copyTo(targetFile, overwrite = true)
                appliedCount++
                themesModified = true
            }.onFailure { error ->
                failedItems += "${item.title}：${error.message ?: "写入失败"}"
            }
        }

        // 3. 默认种子配置与正则预设（合并写入 default-user/settings.json）
        val settingsItems = selectedItems.filter {
            it.category == StarterPackCategory.DEFAULTS || it.category == StarterPackCategory.REGEX
        }
        if (settingsItems.isNotEmpty()) {
            val loadedSettingsResult = loadOrCreateSettingsObject()
            if (loadedSettingsResult.isFailure) {
                val reason = loadedSettingsResult.exceptionOrNull()?.message ?: "settings.json 格式无效"
                settingsItems.forEach { item ->
                    failedItems += "${item.title}：$reason"
                }
            } else {
                val settingsRoot = loadedSettingsResult.getOrThrow()
                var settingsDirty = false

                settingsItems.filter { it.category == StarterPackCategory.DEFAULTS }.forEach { item ->
                    val sourceFile = item.relativePath?.let { File(starterPackRoot, it) }
                    if (sourceFile == null || !sourceFile.isFile) {
                        failedItems += "${item.title}：默认配置种子文件缺失"
                        return@forEach
                    }
                    runCatching {
                        val seedJson = JSONObject(sourceFile.readText(Charsets.UTF_8))
                        val changed = mergeJsonObject(
                            target = settingsRoot,
                            source = seedJson,
                            overwriteExisting = mode == StarterPackApplyMode.OVERWRITE_SELECTED
                        )
                        if (changed) {
                            appliedCount++
                            settingsDirty = true
                        } else {
                            skippedCount++
                        }
                    }.onFailure { error ->
                        failedItems += "${item.title}：${error.message ?: "解析失败"}"
                    }
                }

                settingsItems.filter { it.category == StarterPackCategory.REGEX }.forEach { item ->
                    val sourceFile = item.relativePath?.let { File(starterPackRoot, it) }
                    if (sourceFile == null || !sourceFile.isFile) {
                        failedItems += "${item.title}：正则文件缺失"
                        return@forEach
                    }
                    runCatching {
                        val regexObj = JSONObject(sourceFile.readText(Charsets.UTF_8))
                        if (regexObj.optString("id").isBlank()) {
                            regexObj.put("id", item.id)
                        }
                        val changed = mergeRegexEntry(
                            settingsRoot = settingsRoot,
                            regexEntry = regexObj,
                            overwriteExisting = mode == StarterPackApplyMode.OVERWRITE_SELECTED
                        )
                        if (changed) {
                            appliedCount++
                            settingsDirty = true
                        } else {
                            skippedCount++
                        }
                    }.onFailure { error ->
                        failedItems += "${item.title}：${error.message ?: "解析失败"}"
                    }
                }

                if (settingsDirty) {
                    runCatching {
                        backupFilePath = writeSettingsAtomically(settingsRoot)
                        settingsModified = true
                    }.onFailure { error ->
                        failedItems += "保存 settings.json 失败：${error.message ?: "IO 错误"}"
                    }
                }
            }
        }

        return StarterPackApplyResult(
            appliedCount = appliedCount,
            skippedCount = skippedCount,
            failedItems = failedItems,
            settingsModified = settingsModified,
            extensionsModified = extensionsModified,
            themesModified = themesModified,
            backupFilePath = backupFilePath
        )
    }

    override fun applyDefaultFirstBootIfNeeded(): StarterPackApplyResult? {
        if (firstBootMarkerFile.isFile) {
            return null
        }

        val snapshot = loadSnapshot()
        if (snapshot.isEmpty) {
            return null
        }

        // 老用户覆盖安装升级时已存在 settings.json：只记录标记，绝不静默修改已有用户配置。
        if (settingsFile.isFile) {
            writeFirstBootMarker(
                packVersion = snapshot.packVersion,
                skippedForExistingUser = true,
                appliedCount = 0
            )
            return null
        }

        val defaultIds = snapshot.items
            .filter { it.defaultEnabled && it.available }
            .map { it.id }
            .toSet()

        if (defaultIds.isEmpty()) {
            writeFirstBootMarker(
                packVersion = snapshot.packVersion,
                skippedForExistingUser = false,
                appliedCount = 0
            )
            return null
        }

        val result = applySelection(
            selectedIds = defaultIds,
            mode = StarterPackApplyMode.FILL_MISSING_ONLY
        )
        writeFirstBootMarker(
            packVersion = snapshot.packVersion,
            skippedForExistingUser = false,
            appliedCount = result.appliedCount
        )
        return result
    }

    private fun isItemAvailable(
        category: StarterPackCategory,
        relativePath: String?,
        folderName: String?
    ): Boolean {
        return when (category) {
            StarterPackCategory.EXTENSION -> {
                !folderName.isNullOrBlank() &&
                    File(File(bundledExtensionsRoot, folderName), "manifest.json").isFile
            }

            StarterPackCategory.REGEX,
            StarterPackCategory.THEME,
            StarterPackCategory.DEFAULTS -> {
                !relativePath.isNullOrBlank() && File(starterPackRoot, relativePath).isFile
            }
        }
    }

    private fun isItemInstalled(
        category: StarterPackCategory,
        id: String,
        relativePath: String?,
        targetFileName: String?,
        folderName: String?,
        currentSettings: JSONObject?,
        installedRegexIds: Set<String>
    ): Boolean {
        return when (category) {
            StarterPackCategory.EXTENSION -> {
                !folderName.isNullOrBlank() &&
                    File(File(globalExtensionsDir, folderName), "manifest.json").isFile
            }

            StarterPackCategory.THEME -> {
                !targetFileName.isNullOrBlank() && File(themesDir, targetFileName).isFile
            }

            StarterPackCategory.REGEX -> {
                id in installedRegexIds
            }

            StarterPackCategory.DEFAULTS -> {
                if (currentSettings == null || relativePath.isNullOrBlank()) {
                    false
                } else {
                    val seedFile = File(starterPackRoot, relativePath)
                    if (!seedFile.isFile) {
                        false
                    } else {
                        runCatching {
                            val seed = JSONObject(seedFile.readText(Charsets.UTF_8))
                            jsonContainsAllKeys(currentSettings, seed)
                        }.getOrDefault(false)
                    }
                }
            }
        }
    }

    private fun readSettingsOrNull(): JSONObject? {
        if (!settingsFile.isFile) {
            return null
        }
        return runCatching { JSONObject(settingsFile.readText(Charsets.UTF_8)) }.getOrNull()
    }

    private fun loadOrCreateSettingsObject(): Result<JSONObject> {
        if (!settingsFile.isFile) {
            return Result.success(JSONObject())
        }
        return runCatching {
            val content = settingsFile.readText(Charsets.UTF_8).trim()
            if (content.isEmpty()) {
                JSONObject()
            } else {
                JSONObject(content)
            }
        }
    }

    private fun extractRegexIds(settings: JSONObject?): Set<String> {
        val extSettings = settings?.optJSONObject("extension_settings") ?: return emptySet()
        val regexArray = extSettings.optJSONArray("regex") ?: return emptySet()
        return buildSet {
            for (index in 0 until regexArray.length()) {
                val entry = regexArray.optJSONObject(index) ?: continue
                val id = entry.optString("id").trim()
                if (id.isNotBlank()) {
                    add(id)
                }
            }
        }
    }

    private fun mergeRegexEntry(
        settingsRoot: JSONObject,
        regexEntry: JSONObject,
        overwriteExisting: Boolean
    ): Boolean {
        val extSettings = settingsRoot.optJSONObject("extension_settings")
            ?: JSONObject().also { settingsRoot.put("extension_settings", it) }
        val regexArray = extSettings.optJSONArray("regex")
            ?: JSONArray().also { extSettings.put("regex", it) }

        val targetId = regexEntry.optString("id").trim()
        for (index in 0 until regexArray.length()) {
            val existing = regexArray.optJSONObject(index) ?: continue
            if (existing.optString("id").trim() == targetId) {
                if (!overwriteExisting) {
                    return false
                }
                regexArray.put(index, JSONObject(regexEntry.toString()))
                return true
            }
        }

        regexArray.put(JSONObject(regexEntry.toString()))
        return true
    }

    private fun mergeJsonObject(
        target: JSONObject,
        source: JSONObject,
        overwriteExisting: Boolean
    ): Boolean {
        var changed = false
        val keys = source.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val sourceValue = source.get(key)
            if (!target.has(key) || target.isNull(key)) {
                target.put(key, deepCopyJsonValue(sourceValue))
                changed = true
            } else if (sourceValue is JSONObject && target.opt(key) is JSONObject) {
                if (mergeJsonObject(target.getJSONObject(key), sourceValue, overwriteExisting)) {
                    changed = true
                }
            } else if (overwriteExisting && sourceValue !is JSONArray) {
                if (target.opt(key) != sourceValue) {
                    target.put(key, deepCopyJsonValue(sourceValue))
                    changed = true
                }
            }
        }
        return changed
    }

    private fun jsonContainsAllKeys(target: JSONObject, seed: JSONObject): Boolean {
        val keys = seed.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            if (!target.has(key) || target.isNull(key)) {
                return false
            }
            val seedVal = seed.get(key)
            if (seedVal is JSONObject) {
                val targetVal = target.optJSONObject(key) ?: return false
                if (!jsonContainsAllKeys(targetVal, seedVal)) {
                    return false
                }
            }
        }
        return true
    }

    private fun deepCopyJsonValue(value: Any): Any {
        return when (value) {
            is JSONObject -> JSONObject(value.toString())
            is JSONArray -> JSONArray(value.toString())
            else -> value
        }
    }

    private fun writeSettingsAtomically(settingsRoot: JSONObject): String? {
        defaultUserDir.mkdirs()
        var backupPath: String? = null
        if (settingsFile.isFile) {
            val backupFile = File(defaultUserDir, settingsBackupFileName)
            settingsFile.copyTo(backupFile, overwrite = true)
            backupPath = backupFile.absolutePath
        }

        val tempFile = File(defaultUserDir, settingsTempFileName)
        tempFile.writeText(settingsRoot.toString(2) + "\n", Charsets.UTF_8)
        if (settingsFile.exists() && !settingsFile.delete()) {
            tempFile.copyTo(settingsFile, overwrite = true)
            tempFile.delete()
        } else if (!tempFile.renameTo(settingsFile)) {
            tempFile.copyTo(settingsFile, overwrite = true)
            tempFile.delete()
        }
        return backupPath
    }

    private fun copyDirectoryAtomically(sourceDir: File, targetDir: File) {
        val parent = targetDir.parentFile ?: throw IOException("invalid target parent: ${targetDir.absolutePath}")
        parent.mkdirs()
        val stageDir = File(parent, "${targetDir.name}.sillydroid-stage-${System.currentTimeMillis()}")
        try {
            if (stageDir.exists()) {
                stageDir.deleteRecursively()
            }
            if (!sourceDir.copyRecursively(stageDir, overwrite = true)) {
                throw IOException("copyRecursively failed for ${sourceDir.name}")
            }
            if (targetDir.exists()) {
                targetDir.deleteRecursively()
            }
            if (!stageDir.renameTo(targetDir)) {
                if (!stageDir.copyRecursively(targetDir, overwrite = true)) {
                    throw IOException("failed to promote staged directory ${targetDir.name}")
                }
                stageDir.deleteRecursively()
            }
        } finally {
            if (stageDir.exists()) {
                stageDir.deleteRecursively()
            }
        }
    }

    private fun writeFirstBootMarker(
        packVersion: String,
        skippedForExistingUser: Boolean,
        appliedCount: Int
    ) {
        runCatching {
            serverDataDir.mkdirs()
            val payload = JSONObject()
                .put("packVersion", packVersion)
                .put("skippedForExistingUser", skippedForExistingUser)
                .put("appliedCount", appliedCount)
                .put("appliedAtEpochMs", System.currentTimeMillis())
            firstBootMarkerFile.writeText(payload.toString(2) + "\n", Charsets.UTF_8)
        }
    }
}
