import type { ReactNode } from 'react';

export function Notice({ children, tone = 'info', id }: { children: ReactNode; tone?: 'info' | 'error'; id?: string }) {
  return <p className={`notice notice--${tone}`} id={id} role={tone === 'error' ? 'alert' : 'status'} tabIndex={id ? -1 : undefined}>{children}</p>;
}
