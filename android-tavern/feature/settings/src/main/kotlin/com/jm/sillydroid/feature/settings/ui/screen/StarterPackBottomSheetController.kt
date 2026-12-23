package com.jm.sillydroid.feature.settings.ui.screen

import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.google.android.material.R as MaterialR
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.card.MaterialCardView
import com.google.android.material.checkbox.MaterialCheckBox
import com.jm.sillydroid.core.common.DispatcherProvider
import com.jm.sillydroid.core.model.starterpack.StarterPackApplyMode
import com.jm.sillydroid.core.model.starterpack.StarterPackApplyResult
import com.jm.sillydroid.core.model.starterpack.StarterPackCategory
import com.jm.sillydroid.core.model.starterpack.StarterPackItem
import com.jm.sillydroid.core.model.starterpack.StarterPackSnapshot
import com.jm.sillydroid.domain.starterpack.StarterPackRepository
import com.jm.sillydroid.feature.settings.R
import com.jm.sillydroid.feature.settings.ui.createSettingsDenseIconButton
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class StarterPackBottomSheetController(
    private val activity: AppCompatActivity,
    private val dispatchers: DispatcherProvider,
    private val starterPackRepository: StarterPackRepository,
    private val onApplied: (StarterPackApplyResult) -> Unit
) {
    fun show() {
        activity.lifecycleScope.launch {
            val snapshot = withContext(dispatchers.io) {
                starterPackRepository.loadSnapshot()
            }
            showSheet(snapshot)
        }
    }

    private fun showSheet(snapshot: StarterPackSnapshot) {
        val dialog = BottomSheetDialog(activity)
        val selectedIds = snapshot.items
            .filter { item -> item.available && (item.defaultEnabled || !item.installed) }
            .map { it.id }
            .toMutableSet()

        val content = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(
                dimen(R.dimen.sillydroid_dialog_content_padding_horizontal),
                dimen(R.dimen.sillydroid_dialog_content_padding_vertical),
                dimen(R.dimen.sillydroid_dialog_content_padding_horizontal),
                dimen(R.dimen.sillydroid_dialog_content_padding_vertical)
            )
        }

        content.addView(createTitleRow(dialog, snapshot.title))
        if (snapshot.description.isNotBlank()) {
            content.addView(createBodyText(snapshot.description))
        }
        if (snapshot.packVersion.isNotBlank()) {
            content.addView(
                createMetaText(
                    activity.getString(
                        R.string.bootstrap_settings_starter_pack_version,
                        snapshot.packVersion
                    )
                )
            )
        }

        if (snapshot.isEmpty) {
            content.addView(
                createBodyText(activity.getString(R.string.bootstrap_settings_starter_pack_empty))
            )
        } else {
            val grouped = linkedMapOf(
                StarterPackCategory.EXTENSION to activity.getString(R.string.bootstrap_settings_starter_pack_cat_extensions),
                StarterPackCategory.REGEX to activity.getString(R.string.bootstrap_settings_starter_pack_cat_regex),
                StarterPackCategory.THEME to activity.getString(R.string.bootstrap_settings_starter_pack_cat_themes),
                StarterPackCategory.DEFAULTS to activity.getString(R.string.bootstrap_settings_starter_pack_cat_defaults)
            )

            grouped.forEach { (category, groupTitle) ->
                val categoryItems = snapshot.items.filter { it.category == category }
                if (categoryItems.isNotEmpty()) {
                    content.addView(createCategoryCard(groupTitle, categoryItems, selectedIds))
                }
            }

            content.addView(createActionRow(dialog, selectedIds))
        }

        dialog.setContentView(createSheetScrollContainer(content))
        dialog.setOnShowListener { expandBottomSheet(dialog) }
        dialog.show()
    }

    private fun createCategoryCard(
        groupTitle: String,
        items: List<StarterPackItem>,
        selectedIds: MutableSet<String>
    ): MaterialCardView {
        val card = MaterialCardView(activity).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dimen(R.dimen.sillydroid_space_md)
            }
        }

        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val pad = dimen(R.dimen.sillydroid_panel_padding)
            setPadding(pad, pad, pad, pad)
        }

        container.addView(
            TextView(activity).apply {
                setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsCardTitle)
                text = groupTitle
                setTextColor(resolveColor(MaterialR.attr.colorOnSurface))
            }
        )

        items.forEach { item ->
            container.addView(createItemRow(item, selectedIds))
        }

        card.addView(container)
        return card
    }

    private fun createItemRow(
        item: StarterPackItem,
        selectedIds: MutableSet<String>
    ): LinearLayout {
        val row = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.TOP
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dimen(R.dimen.sillydroid_space_sm)
            }
        }

        val checkBox = MaterialCheckBox(activity).apply {
            isEnabled = item.available
            isChecked = item.available && (item.id in selectedIds)
            setOnCheckedChangeListener { _, checked ->
                if (checked) {
                    selectedIds.add(item.id)
                } else {
                    selectedIds.remove(item.id)
                }
            }
        }

        val textColumn = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dimen(R.dimen.sillydroid_space_xs)
            }
        }

        val statusLabel = when {
            !item.available -> activity.getString(R.string.bootstrap_settings_starter_pack_status_unavailable)
            item.installed -> activity.getString(R.string.bootstrap_settings_starter_pack_status_installed)
            else -> activity.getString(R.string.bootstrap_settings_starter_pack_status_missing)
        }

        textColumn.addView(
            TextView(activity).apply {
                setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsBody)
                text = "${item.title}  [$statusLabel]"
                setTextColor(resolveColor(MaterialR.attr.colorOnSurface))
            }
        )

        if (item.description.isNotBlank()) {
            textColumn.addView(
                TextView(activity).apply {
                    setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsBody)
                    text = item.description
                    setTextColor(resolveColor(MaterialR.attr.colorOnSurfaceVariant))
                }
            )
        }

        row.addView(checkBox)
        row.addView(textColumn)
        return row
    }

    private fun createActionRow(
        dialog: BottomSheetDialog,
        selectedIds: Set<String>
    ): LinearLayout {
        val row = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dimen(R.dimen.sillydroid_space_md)
            }
        }

        val fillMissingButton = MaterialButton(activity).apply {
            text = activity.getString(R.string.bootstrap_settings_starter_pack_apply_fill_missing)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dimen(R.dimen.sillydroid_space_xs)
            }
            setOnClickListener {
                executeApply(dialog, selectedIds.toSet(), StarterPackApplyMode.FILL_MISSING_ONLY)
            }
        }

        val overwriteButton = MaterialButton(
            activity,
            null,
            MaterialR.attr.materialButtonOutlinedStyle
        ).apply {
            text = activity.getString(R.string.bootstrap_settings_starter_pack_apply_overwrite)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener {
                executeApply(dialog, selectedIds.toSet(), StarterPackApplyMode.OVERWRITE_SELECTED)
            }
        }

        row.addView(fillMissingButton)
        row.addView(overwriteButton)
        return row
    }

    private fun executeApply(
        dialog: BottomSheetDialog,
        selectedIds: Set<String>,
        mode: StarterPackApplyMode
    ) {
        if (selectedIds.isEmpty()) {
            Toast.makeText(
                activity,
                activity.getString(R.string.bootstrap_settings_starter_pack_none_selected),
                Toast.LENGTH_SHORT
            ).show()
            return
        }

        activity.lifecycleScope.launch {
            val result = withContext(dispatchers.io) {
                starterPackRepository.applySelection(selectedIds, mode)
            }
            dialog.dismiss()
            val summary = buildString {
                append(
                    activity.getString(
                        R.string.bootstrap_settings_starter_pack_apply_result,
                        result.appliedCount,
                        result.skippedCount
                    )
                )
                if (result.failedItems.isNotEmpty()) {
                    append("\n失败：")
                    append(result.failedItems.joinToString("；"))
                }
            }
            Toast.makeText(activity, summary, Toast.LENGTH_LONG).show()
            onApplied(result)
        }
    }

    private fun createTitleRow(dialog: BottomSheetDialog, title: String): LinearLayout {
        return LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(
                TextView(activity).apply {
                    setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsSectionTitle)
                    text = title
                    setTextColor(resolveColor(MaterialR.attr.colorOnSurface))
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                }
            )
            addView(
                activity.createSettingsDenseIconButton(
                    iconResId = R.drawable.ic_close,
                    contentDescriptionResId = R.string.bootstrap_settings_host_runtime_patch_close,
                    onClick = dialog::dismiss
                )
            )
        }
    }

    private fun createBodyText(content: String): TextView {
        return TextView(activity).apply {
            setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsBody)
            text = content
            setTextColor(resolveColor(MaterialR.attr.colorOnSurfaceVariant))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dimen(R.dimen.sillydroid_space_xs)
            }
        }
    }

    private fun createMetaText(content: String): TextView {
        return TextView(activity).apply {
            setTextAppearance(R.style.TextAppearance_SillyDroid_SettingsBody)
            text = content
            setTextColor(resolveColor(MaterialR.attr.colorPrimary))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dimen(R.dimen.sillydroid_space_xs)
            }
        }
    }

    private fun createSheetScrollContainer(content: View): ScrollView {
        val maxHeight = (activity.resources.displayMetrics.heightPixels * bottomSheetHeightFraction).toInt()
        return ScrollView(activity).apply {
            isFillViewport = false
            overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                maxHeight
            )
            addView(content)
        }
    }

    private fun expandBottomSheet(dialog: BottomSheetDialog) {
        val bottomSheet = dialog.findViewById<FrameLayout>(MaterialR.id.design_bottom_sheet) ?: return
        val targetHeight = (activity.resources.displayMetrics.heightPixels * bottomSheetHeightFraction).toInt()
        bottomSheet.layoutParams = bottomSheet.layoutParams.apply {
            height = targetHeight
        }
        val behavior = BottomSheetBehavior.from(bottomSheet)
        behavior.peekHeight = targetHeight
        behavior.state = BottomSheetBehavior.STATE_EXPANDED
    }

    private fun dimen(resId: Int): Int = activity.resources.getDimensionPixelSize(resId)

    private fun resolveColor(attrResId: Int): Int {
        val typedValue = TypedValue()
        activity.theme.resolveAttribute(attrResId, typedValue, true)
        return typedValue.data
    }

    private companion object {
        private const val bottomSheetHeightFraction = 0.82f
    }
}
