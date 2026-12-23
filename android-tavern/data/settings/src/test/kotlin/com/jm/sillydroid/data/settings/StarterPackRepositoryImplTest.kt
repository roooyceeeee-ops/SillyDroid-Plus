package com.jm.sillydroid.data.settings

import com.jm.sillydroid.core.model.starterpack.StarterPackApplyMode
import com.jm.sillydroid.core.model.starterpack.StarterPackCategory
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class StarterPackRepositoryImplTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun createFixture(): Triple<File, File, File> {
        val starterPackRoot = tempFolder.newFolder("starter-pack")
        val bundledExtensionsRoot = tempFolder.newFolder("bundled-extensions")
        val serverDataDir = tempFolder.newFolder("server-data")

        File(starterPackRoot, "regex").mkdirs()
        File(starterPackRoot, "themes").mkdirs()
        File(starterPackRoot, "defaults").mkdirs()

        File(starterPackRoot, "manifest.json").writeText(
            """
            {
              "schemaVersion": 1,
              "packVersion": "1.0.0",
              "title": "Test Pack",
              "description": "Test Description",
              "items": [
                {
                  "id": "ext-demo",
                  "category": "extension",
                  "title": "Demo Mod",
                  "description": "Offline mod",
                  "defaultEnabled": true,
                  "folderName": "DemoMod"
                },
                {
                  "id": "sillydroid-preset-think-fold",
                  "category": "regex",
                  "title": "Think Fold",
                  "description": "Fold think tags",
                  "defaultEnabled": true,
                  "relativePath": "regex/think-fold.json"
                },
                {
                  "id": "sillydroid-preset-dialogue-highlight",
                  "category": "regex",
                  "title": "Dialogue Highlight",
                  "description": "Optional highlight",
                  "defaultEnabled": false,
                  "relativePath": "regex/dialogue.json"
                },
                {
                  "id": "theme-mist-dark",
                  "category": "theme",
                  "title": "Mist Dark",
                  "description": "Dark theme",
                  "defaultEnabled": true,
                  "relativePath": "themes/MistDark.json",
                  "targetFileName": "MistDark.json"
                },
                {
                  "id": "defaults-mobile-zh",
                  "category": "defaults",
                  "title": "Chinese Defaults",
                  "description": "Seed defaults",
                  "defaultEnabled": true,
                  "relativePath": "defaults/settings-seed.json"
                }
              ]
            }
            """.trimIndent(),
            Charsets.UTF_8
        )

        File(starterPackRoot, "regex/think-fold.json").writeText(
            """{"id":"sillydroid-preset-think-fold","scriptName":"Think Fold","findRegex":"/think/g","replaceString":"folded","disabled":false}""",
            Charsets.UTF_8
        )
        File(starterPackRoot, "regex/dialogue.json").writeText(
            """{"id":"sillydroid-preset-dialogue-highlight","scriptName":"Dialogue","findRegex":"/quote/g","replaceString":"styled","disabled":true}""",
            Charsets.UTF_8
        )
        File(starterPackRoot, "themes/MistDark.json").writeText(
            """{"name":"SillyDroid-MistDark","blur_strength":4}""",
            Charsets.UTF_8
        )
        File(starterPackRoot, "defaults/settings-seed.json").writeText(
            """{"language":"zh-cn","power_user":{"font_scale":1.0,"fast_ui_mode":true}}""",
            Charsets.UTF_8
        )

        val demoExtDir = File(bundledExtensionsRoot, "DemoMod").apply { mkdirs() }
        File(demoExtDir, "manifest.json").writeText(
            """{"display_name":"Demo Mod","sillydroid_bundle_category":"starter"}""",
            Charsets.UTF_8
        )
        File(demoExtDir, "index.js").writeText("console.log('demo');", Charsets.UTF_8)

        return Triple(starterPackRoot, bundledExtensionsRoot, serverDataDir)
    }

    @Test
    fun freshInstallAppliesDefaultEnabledItemsOnly() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)

        val firstBootResult = repo.applyDefaultFirstBootIfNeeded()
        assertNotNull(firstBootResult)
        assertEquals(4, firstBootResult!!.appliedCount)
        assertTrue(firstBootResult.failedItems.isEmpty())
        assertTrue(File(serverDataDir, "extensions/DemoMod/manifest.json").isFile)
        assertTrue(File(serverDataDir, "data/default-user/themes/MistDark.json").isFile)

        val settingsJson = JSONObject(File(serverDataDir, "data/default-user/settings.json").readText(Charsets.UTF_8))
        assertEquals("zh-cn", settingsJson.getString("language"))
        val regexArray = settingsJson.getJSONObject("extension_settings").getJSONArray("regex")
        assertEquals(1, regexArray.length())
        assertEquals("sillydroid-preset-think-fold", regexArray.getJSONObject(0).getString("id"))

        // 再次调用应幂等返回 null
        assertNull(repo.applyDefaultFirstBootIfNeeded())
    }

    @Test
    fun existingUserUpgradeDoesNotModifySettingsOnFirstBoot() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val settingsFile = File(serverDataDir, "data/default-user/settings.json")
        settingsFile.parentFile!!.mkdirs()
        val originalText = """{"language":"en","custom_flag":true}"""
        settingsFile.writeText(originalText, Charsets.UTF_8)

        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)
        assertNull(repo.applyDefaultFirstBootIfNeeded())
        assertEquals(originalText, settingsFile.readText(Charsets.UTF_8))
        assertFalse(File(serverDataDir, "extensions/DemoMod/manifest.json").exists())
    }

    @Test
    fun fillMissingPreservesUserCustomRegexAndCreatesBackup() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val settingsFile = File(serverDataDir, "data/default-user/settings.json")
        settingsFile.parentFile!!.mkdirs()
        settingsFile.writeText(
            """
            {
              "language": "en",
              "extension_settings": {
                "regex": [
                  {"id": "user-custom-1", "scriptName": "My Custom Regex", "findRegex": "/abc/g", "replaceString": "xyz"}
                ]
              }
            }
            """.trimIndent(),
            Charsets.UTF_8
        )

        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)
        val result = repo.applySelection(
            selectedIds = setOf("sillydroid-preset-think-fold", "defaults-mobile-zh"),
            mode = StarterPackApplyMode.FILL_MISSING_ONLY
        )

        assertTrue(result.settingsModified)
        assertNotNull(result.backupFilePath)
        assertTrue(File(result.backupFilePath!!).isFile)

        val merged = JSONObject(settingsFile.readText(Charsets.UTF_8))
        // 已有 language 不被 FILL_MISSING_ONLY 覆盖
        assertEquals("en", merged.getString("language"))
        // 缺失的 power_user 被补齐
        assertTrue(merged.getJSONObject("power_user").getBoolean("fast_ui_mode"))
        // 用户自建正则完整保留，同时追加了内置正则
        val regexArray = merged.getJSONObject("extension_settings").getJSONArray("regex")
        assertEquals(2, regexArray.length())
        assertEquals("user-custom-1", regexArray.getJSONObject(0).getString("id"))
        assertEquals("sillydroid-preset-think-fold", regexArray.getJSONObject(1).getString("id"))

        // 重复执行 FILL_MISSING_ONLY 应全部跳过
        val secondRun = repo.applySelection(
            selectedIds = setOf("sillydroid-preset-think-fold", "defaults-mobile-zh"),
            mode = StarterPackApplyMode.FILL_MISSING_ONLY
        )
        assertEquals(0, secondRun.appliedCount)
        assertEquals(2, secondRun.skippedCount)
        assertFalse(secondRun.settingsModified)
    }

    @Test
    fun overwriteSelectedUpdatesMatchingPresetWithoutTouchingUserRegex() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val settingsFile = File(serverDataDir, "data/default-user/settings.json")
        settingsFile.parentFile!!.mkdirs()
        settingsFile.writeText(
            """
            {
              "extension_settings": {
                "regex": [
                  {"id": "user-custom-1", "scriptName": "Keep Me"},
                  {"id": "sillydroid-preset-think-fold", "scriptName": "Old Version", "replaceString": "old"}
                ]
              }
            }
            """.trimIndent(),
            Charsets.UTF_8
        )

        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)
        val result = repo.applySelection(
            selectedIds = setOf("sillydroid-preset-think-fold"),
            mode = StarterPackApplyMode.OVERWRITE_SELECTED
        )

        assertEquals(1, result.appliedCount)
        val regexArray: JSONArray = JSONObject(settingsFile.readText(Charsets.UTF_8))
            .getJSONObject("extension_settings")
            .getJSONArray("regex")
        assertEquals(2, regexArray.length())
        assertEquals("user-custom-1", regexArray.getJSONObject(0).getString("id"))
        assertEquals("folded", regexArray.getJSONObject(1).getString("replaceString"))
    }

    @Test
    fun corruptedSettingsJsonFailsGracefullyWithoutOverwriting() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val settingsFile = File(serverDataDir, "data/default-user/settings.json")
        settingsFile.parentFile!!.mkdirs()
        settingsFile.writeText("{ broken json", Charsets.UTF_8)

        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)
        val result = repo.applySelection(
            selectedIds = setOf("sillydroid-preset-think-fold"),
            mode = StarterPackApplyMode.OVERWRITE_SELECTED
        )

        assertFalse(result.settingsModified)
        assertEquals(1, result.failedItems.size)
        assertEquals("{ broken json", settingsFile.readText(Charsets.UTF_8))
    }

    @Test
    fun loadSnapshotReportsAvailabilityAndInstallState() {
        val (starterPackRoot, bundledExtensionsRoot, serverDataDir) = createFixture()
        val repo = StarterPackRepositoryImpl(starterPackRoot, bundledExtensionsRoot, serverDataDir)

        val before = repo.loadSnapshot()
        assertEquals("1.0.0", before.packVersion)
        assertEquals(5, before.items.size)
        assertEquals(4, before.missingRecommendedCount)
        assertTrue(before.items.first { it.category == StarterPackCategory.EXTENSION }.available)
        assertFalse(before.items.first { it.category == StarterPackCategory.EXTENSION }.installed)

        repo.applyDefaultFirstBootIfNeeded()
        val after = repo.loadSnapshot()
        assertEquals(0, after.missingRecommendedCount)
        assertTrue(after.items.first { it.id == "ext-demo" }.installed)
        assertFalse(after.items.first { it.id == "sillydroid-preset-dialogue-highlight" }.installed)
    }
}
