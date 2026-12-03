import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { KeyRound, Save } from "lucide-react";
import { useState } from "react";
import { changePassword, setAuthToken } from "../lib/api";
import { PasswordInput } from "../components/PasswordInput";
import { Button, Field } from "../components/ui";

export function ChangePasswordRoute() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({ current_password: "", new_password: "", confirm_password: "" });
  const [error, setError] = useState("");

  const mutation = useMutation({
    mutationFn: changePassword,
    onSuccess: async (result) => {
      // The change signs out older sessions, this one included, so keep the new token.
      if (result?.token) setAuthToken(result.token);
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      navigate({ to: "/" });
    },
    onError: (nextError) => setError(nextError.message),
  });

  function submit(event) {
    event.preventDefault();
    setError("");
    if (form.new_password !== form.confirm_password) {
      setError("New password and confirmation do not match.");
      return;
    }
    mutation.mutate({
      current_password: form.current_password,
      new_password: form.new_password,
    });
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ops-bg p-6 text-neutral-200">
      <form className="glass-panel w-full max-w-sm rounded-lg p-6" onSubmit={submit}>
        <div className="mb-5 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-md border border-ops-line bg-ops-red/10 text-ops-red">
            <KeyRound size={20} />
          </div>
          <div>
            <h1 className="text-base font-bold text-ops-red">Change password</h1>
            <p className="text-[11px] text-neutral-500">Set a new password before using the console.</p>
          </div>
        </div>

        <Field className="mb-3" label="Temporary password">
          <PasswordInput
            autoComplete="current-password"
            value={form.current_password}
            onChange={(event) => setForm({ ...form, current_password: event.target.value })}
          />
        </Field>
        <Field className="mb-3" label="New password">
          <PasswordInput
            autoComplete="new-password"
            value={form.new_password}
            onChange={(event) => setForm({ ...form, new_password: event.target.value })}
          />
        </Field>
        <Field className="mb-3" label="Confirm new password">
          <PasswordInput
            autoComplete="new-password"
            value={form.confirm_password}
            onChange={(event) => setForm({ ...form, confirm_password: event.target.value })}
          />
        </Field>

        {error ? <p className="mb-3 text-xs text-ops-red">{error}</p> : null}
        <Button className="w-full" type="submit" disabled={mutation.isPending}>
          <Save size={14} /> {mutation.isPending ? "Saving..." : "Save new password"}
        </Button>
      </form>
    </main>
  );
}

