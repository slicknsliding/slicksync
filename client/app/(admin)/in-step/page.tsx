'use client';

import { Fragment } from 'react';
import { InStepPage } from '@/components/in-step/InStepPage';
import { TVPageProvider } from '@/components/tv/TVPageProvider';
import { useIsTV } from '@/lib/hooks/useIsTV';

export default function Page() {
  const Wrapper = useIsTV() ? TVPageProvider : Fragment;
  return (
    <Wrapper>
      <InStepPage />
    </Wrapper>
  );
}
