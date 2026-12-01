import { InputHTMLAttributes, forwardRef } from "react";

interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  icon?: React.ReactNode;
}

const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ icon, className = "", ...props }, ref) => {
    return (
      <div className={`relative ${className}`}>
        {icon && (
          <div className="absolute left-3 top-1/2 -translate-y-1/2 text-text-placeholder">
            {icon}
          </div>
        )}
        <input
          ref={ref}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          className={`w-full h-9 bg-bg-surface rounded-full text-callout tracking-[-0.15px] text-text-primary placeholder:text-text-placeholder outline-none field-soft ${
            icon ? "pl-9 pr-3.5" : "px-3.5"
          }`}
          {...props}
        />
      </div>
    );
  },
);

Input.displayName = "Input";

export default Input;
