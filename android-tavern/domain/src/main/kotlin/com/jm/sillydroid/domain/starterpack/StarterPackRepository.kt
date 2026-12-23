package com.jm.sillydroid.domain.starterpack

import com.jm.sillydroid.core.model.starterpack.StarterPackApplyMode
import com.jm.sillydroid.core.model.starterpack.StarterPackApplyResult
import com.jm.sillydroid.core.model.starterpack.StarterPackSnapshot

interface StarterPackRepository {
    fun loadSnapshot(): StarterPackSnapshot

    fun applySelection(
        selectedIds: Set<String>,
        mode: StarterPackApplyMode
    ): StarterPackApplyResult

    /**
     * 仅在全新安装（无已有 settings.json 且尚未执行过首次注入）时自动写入默认启用的预设项。
     * 老用户升级场景返回 null，绝不静默修改已有配置。
     */
    fun applyDefaultFirstBootIfNeeded(): StarterPackApplyResult?
}
