/**
 * Token 估算与切片工具（切块计量的统一口径）。
 *
 * 为什么用 token 不用字符：中英混排时字符数与 token 数严重不成比例
 * （1 个汉字 ≈ 1.5 token 的 1/1.5，1 个英文单词 ≈ 1~2 token 但 4~6 字符），
 * 按字符切块会导致英文块比中文块大 2~3 倍（token 口径）。
 *
 * 估算是近似的（中文 1.5 字/token、其他 4 字符/token），不调 tokenizer API——
 * 切块场景只需要量级一致，不需要精确计数。
 */

/** 估算文本 token 数（中文约 1.5 字/token，英文约 4 字符/token） */
export function estimateTokens(text: string): number {
  const cjk = (text.match(/[一-鿿]/g) ?? []).length;
  const other = text.length - cjk;
  return Math.ceil(cjk / 1.5 + other / 4);
}

/** 按估算 token 数从头部截取文本（硬切兜底用，返回 [片段, 剩余]） */
export function sliceByTokens(text: string, maxTokens: number): [string, string] {
  if (estimateTokens(text) <= maxTokens) return [text, ''];
  // 由文本自身的字符/token 密度换算字符预算，再按预算切
  const density = text.length / estimateTokens(text); // 字符/token
  const charBudget = Math.max(1, Math.floor(maxTokens * density));
  return [text.slice(0, charBudget), text.slice(charBudget)];
}
