import type { ComponentProps } from 'react';

type Props = Omit<ComponentProps<'button'>, 'className'> & { variant?: 'primary' | 'secondary' | 'quiet' };

export function Button({ variant = 'secondary', type = 'button', ...props }: Props) {
  return <button type={type} className={`button button--${variant}`} {...props} />;
}
