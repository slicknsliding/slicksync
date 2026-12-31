// One-column pages (a person, a group, an addon...) keep their boxes to a
// readable width in the middle of the screen. Grid pages fill the width with
// more cards per row and pass `column: false`.
export const PAGE_COLUMN_MAX = '1180px';

export function pageColumn(layoutMode: string, column: boolean): { className: string; style?: { maxWidth: string } } {
  if (layoutMode === 'nebula') {
    return { className: 'mx-auto', style: { maxWidth: column ? `min(${PAGE_COLUMN_MAX}, 92vw)` : 'min(120rem, 92vw)' } };
  }
  return column ? { className: 'mx-auto', style: { maxWidth: PAGE_COLUMN_MAX } } : { className: '' };
}
