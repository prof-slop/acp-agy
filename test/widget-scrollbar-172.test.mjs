import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWidgetViewerHtml } from '../src/server/widget-store.mjs';

test('#172 viewer reserves scrollbar space so width-scaled content cannot loop', () => {
  // A scrollbar that takes width shrinks width-scaled content, which hides the
  // scrollbar, which grows the content again: the frame gets stuck with an
  // empty scrollbar. A stable gutter keeps the content width constant.
  const page = buildWidgetViewerHtml({ id: 'widget_x', title: 'x', html: '<div>x</div>' });
  assert.match(page, /html\s*\{[^}]*scrollbar-gutter: stable;/);
});
