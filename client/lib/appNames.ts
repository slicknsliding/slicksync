// The apps SlickSync signs in to, with their own names and logos.
import type { InStepApp } from '@/lib/api';

export const APPS: Record<InStepApp, { name: string; logo: string }> = {
  stremio: { name: 'Stremio', logo: '/logos/stremio.svg' },
  nuvio: { name: 'Nuvio', logo: '/logos/nuvio.png' },
  jellyfin: { name: 'Jellyfin', logo: '/logos/jellyfin.svg' },
  aiostreams: { name: 'AIOStreams', logo: '/logos/aiostreams.png' },
  aiometadata: { name: 'AIOMetadata', logo: '/logos/aiometadata.png' },
};

export const APP_ORDER = Object.keys(APPS) as InStepApp[];
