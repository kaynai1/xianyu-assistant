import './table-loading-state.css';

export function TableLoadingState({
  label,
  className = '',
  spinnerClassName = '',
}: {
  label: string;
  className?: string;
  spinnerClassName?: string;
}) {
  return (
    <div
      className={`table-loading-state${className ? ` ${className}` : ''}`}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span
        className={`table-loading-spinner${spinnerClassName ? ` ${spinnerClassName}` : ''}`}
        aria-hidden="true"
      />
      {label}
    </div>
  );
}
