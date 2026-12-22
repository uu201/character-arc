const hypotheticalOrNegative = /尚未|并未|未能|未曾|未(?:生成|创建|提交|保存|暂存|写入|完成)|没有|无法|不能|不会|不要|不应|假如|如果|例如|比如/

function isStagingClaim(sentence: string): boolean {
  if (hypotheticalOrNegative.test(sentence)) return false
  return /(?:已经|现已|已)(?:为你|为您)?(?:成功)?(?:暂存|提交.{0,12}(?:审阅|变更)|(?:生成|创建|保存|添加|放入|加入|完成).{0,32}(?:暂存|待审阅|待确认|变更))/.test(sentence)
    || /(?:已经|现已|已)(?:将|把).{0,32}(?:暂存|待审阅|待确认)/.test(sentence)
    || /(?:暂存区|待审阅区).{0,12}(?:已|已经)(?:有|新增|包含)/.test(sentence)
}

/** 仅拦截明确声称已经暂存的答复；讨论、计划和失败说明不触发写操作。 */
export function claimsStagedChanges(text: string): boolean {
  return text.split(/[。！？!?\n]/).some(isStagingClaim)
}

export function omitUnverifiedStagingClaims(text: string): string {
  const batchComplete = /(?:已(?:经)?(?:全部|悉数)|(?:全部|均|都|悉数)已(?:经)?)(?:完成|修改|写回|暂存|录入|更新|新增|删除|润色)|已(?:经)?(?:完成|修改|写回|录入|更新|润色)(?:了)?(?:所有|全部)/
  return text.split(/(?<=[。！？!?])|(?=\n)|(?<=\n)/)
    .filter((sentence) => !isStagingClaim(sentence) && !(batchComplete.test(sentence) && !hypotheticalOrNegative.test(sentence)))
    .join('').trim()
}

export const STAGING_RECOVERY_INSTRUCTION = `【暂存结果核验】
系统检查发现：你刚才声称已生成暂存变更，但本轮实际没有任何暂存记录。前述成功声明无效。
请继续完成原始用户任务，使用可用的 stage_* 工具实际生成暂存内容；不要只重复计划、把改稿贴在聊天里或让用户再提醒一次。
之前的读取结果仅供参考，需要完整原文或目标 ID 时继续读取，不得编造定位信息。只处理原任务，不扩展范围。
如果用户只是在讨论、要求建议或明确不需要暂存，请纠正前述声明并如实解释，不要擅自调用写工具。
工具失败或任务受阻时说明真实原因；只有 stage_* 成功后才能声称已生成待审阅的变更。`
