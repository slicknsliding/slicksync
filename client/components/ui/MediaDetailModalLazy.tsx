'use client';

import dynamic from 'next/dynamic';

// The title popup is ~1,900 lines that open on a click. Loading it when it is
// first opened instead of with the page takes a real chunk out of every page's
// first load - it is by far the largest single thing in the shared bundle.
export const MediaDetailModal = dynamic(
  () => import('./MediaDetailModal').then((m) => m.MediaDetailModal),
  { ssr: false }
);
