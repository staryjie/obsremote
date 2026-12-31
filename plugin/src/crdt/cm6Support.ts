/** CodeMirror 6 / Obsidian 编辑器 API 的运行时能力检测（防御 Obsidian/CM 更新后的 API 变化）。 */
export interface Cm6SupportDeps {
  EditorView?: unknown;
  ViewPlugin?: unknown;
  Compartment?: unknown;
  Transaction?: unknown;
  editorInfoField?: unknown;
  yCollab?: unknown;
}

/** 返回缺失或形状不符的 API 名称；空数组表示支持编辑器绑定。 */
export function cm6SupportProblems(deps: Cm6SupportDeps): string[] {
  const missing: string[] = [];
  if (typeof deps.EditorView !== 'function') missing.push('EditorView');
  const viewPlugin = deps.ViewPlugin as { fromClass?: unknown } | undefined;
  if (typeof viewPlugin?.fromClass !== 'function') missing.push('ViewPlugin.fromClass');
  if (typeof deps.Compartment !== 'function') missing.push('Compartment');
  const transaction = deps.Transaction as { addToHistory?: { of?: unknown } } | undefined;
  if (typeof transaction?.addToHistory?.of !== 'function') missing.push('Transaction.addToHistory');
  if (deps.editorInfoField === undefined || deps.editorInfoField === null) missing.push('editorInfoField');
  if (typeof deps.yCollab !== 'function') missing.push('yCollab');
  return missing;
}
