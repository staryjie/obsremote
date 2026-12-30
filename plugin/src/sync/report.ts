import type { SyncReport } from './engine';

/** 同步结果文案（M4 §4.7）：首行计数，副本/未解决冲突各自成行，列表最多列 3 条。 */
export function describeSyncReport(report: SyncReport): string {
  const lines: string[] = [];
  let head = `obsremote: 同步完成：上传 ${report.uploaded} · 下载 ${report.downloaded} · 本地删除 ${report.deletedLocal} · 远端删除 ${report.deletedRemote}`;
  if (report.merged > 0) head += ` · 合并 ${report.merged}`;
  lines.push(head);
  if (report.copies.length > 0) {
    const shown = report.copies.slice(0, 3).join('、');
    const rest = report.copies.length > 3 ? ` … 其余 ${report.copies.length - 3} 个` : '';
    lines.push(`已生成 ${report.copies.length} 个冲突副本：${shown}${rest}`);
  }
  if (report.conflicts.length > 0) {
    lines.push(`${report.conflicts.length} 个文件未解决（已跳过）：`);
    for (const conflict of report.conflicts.slice(0, 3)) {
      lines.push(`- ${conflict.path}（${conflict.reason}）`);
    }
    if (report.conflicts.length > 3) lines.push(`… 其余 ${report.conflicts.length - 3} 个`);
  }
  if (report.skipped.length > 0) lines.push(`${report.skipped.length} 个文件被跳过`);
  return lines.join('\n');
}

/** 有冲突副本或未解决冲突时提示停留更久。 */
export function syncNoticeDuration(report: SyncReport): number {
  return report.copies.length > 0 || report.conflicts.length > 0 ? 10000 : 5000;
}
