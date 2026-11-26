import type { ReactNode } from 'react';

export function Notice({ children, tone = 'info', id, icon }: {
  children: ReactNode; tone?: 'info' | 'error' | 'warning'; id?: string; icon?: ReactNode;
}) {
  return <p className={`notice notice--${tone}`} id={id} role={tone === 'error' ? 'alert' : 'status'} tabIndex={id ? -1 : undefined}>
    {icon}{icon ? <span>{children}</span> : children}
  </p>;
}
