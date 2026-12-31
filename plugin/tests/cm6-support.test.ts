import { describe, expect, it } from 'vitest';
import { cm6SupportProblems } from '../src/crdt/cm6Support';

describe('cm6SupportProblems', () => {
  const valid = {
    EditorView: class {},
    ViewPlugin: { fromClass: () => ({}) },
    Compartment: class {},
    Transaction: { addToHistory: { of: () => ({}) } },
    editorInfoField: {},
    yCollab: () => [],
  };

  it('所有 API 齐全时没有问题', () => {
    expect(cm6SupportProblems(valid)).toEqual([]);
  });

  it('列出缺失或形状不符的 API', () => {
    expect(cm6SupportProblems({ ...valid, EditorView: undefined })).toEqual(['EditorView']);
    expect(cm6SupportProblems({ ...valid, ViewPlugin: {} })).toEqual(['ViewPlugin.fromClass']);
    expect(cm6SupportProblems({ ...valid, Transaction: {} })).toEqual(['Transaction.addToHistory']);
    expect(cm6SupportProblems({ ...valid, editorInfoField: undefined, yCollab: null })).toEqual([
      'editorInfoField',
      'yCollab',
    ]);
  });
});
