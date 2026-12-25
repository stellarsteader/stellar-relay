import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type FormEvent,
} from "react";
import { Icon } from "./icon";

/** The sign-in service stores at most 72 bytes of a password; longer ones are refused before submit. */
export function checkPasswordLength(event: FormEvent<HTMLInputElement>) {
  const input = event.currentTarget;
  input.setCustomValidity(
    new TextEncoder().encode(input.value).length > 72
      ? "Use at most 72 characters (fewer with non-English letters)."
      : "",
  );
}

type PasswordFieldProps = Omit<ComponentPropsWithoutRef<"input">, "type"> & {
  label: string;
  help?: string;
};

export function PasswordField({
  id,
  label,
  help,
  disabled,
  "aria-describedby": describedBy,
  ...props
}: PasswordFieldProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const helpId = help ? `${inputId}-help` : undefined;
  const input = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const form = input.current?.form;
    if (!form) return;
    const conceal = () => setVisible(false);
    form.addEventListener("reset", conceal);
    return () => form.removeEventListener("reset", conceal);
  }, []);

  return (
    <div className="field password-field">
      <label htmlFor={inputId}>{label}</label>
      <div className="password-input">
        <input
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          {...props}
          ref={input}
          id={inputId}
          type={visible ? "text" : "password"}
          disabled={disabled}
          aria-describedby={[describedBy, helpId].filter(Boolean).join(" ") || undefined}
        />
        <button
          type="button"
          className="password-toggle"
          aria-label={`${visible ? "Hide" : "Show"} ${label.toLowerCase()}`}
          aria-controls={inputId}
          disabled={disabled}
          onClick={() => setVisible((previous) => !previous)}
        >
          <Icon name={visible ? "eye-off" : "eye"} />
        </button>
      </div>
      {help && (
        <span className="help" id={helpId}>
          {help}
        </span>
      )}
    </div>
  );
}

export function NewPasswordFields({ disabled }: { disabled: boolean }) {
  return (
    <>
      <PasswordField
        label="New password"
        name="new_password"
        autoComplete="new-password"
        placeholder="12 to 72 characters"
        minLength={12}
        required
        disabled={disabled}
        onInput={checkPasswordLength}
      />
      <PasswordField
        label="Confirm new password"
        name="confirm_password"
        autoComplete="new-password"
        minLength={12}
        required
        disabled={disabled}
      />
    </>
  );
}
