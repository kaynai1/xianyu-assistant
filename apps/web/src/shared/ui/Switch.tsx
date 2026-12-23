import type { ButtonHTMLAttributes } from 'react';
import './switch.css';

export type SwitchProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'role' | 'aria-checked' | 'onChange' | 'onClick'> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
};

/** Controlled switch. Native button behavior supports Space/Enter and disabled state. */
export function Switch({ checked, onCheckedChange, className = '', ...buttonProps }: SwitchProps) {
  return <button {...buttonProps} type="button" className={`ui-switch${checked ? ' on' : ''} ${className}`.trim()} role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)}><span aria-hidden="true" /></button>;
}
