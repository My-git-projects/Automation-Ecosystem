import React from 'react';
import { ICON_PATHS } from './icons';

export function Icon({ name, cls = '' }: { name: string; cls?: string }) {
  return (
    <svg className={'ic ' + cls} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICON_PATHS[name] || ICON_PATHS.doc }} />
  );
}
