import { getAuthRedirectUrl, getSupabaseClient, redirectIfAuthenticated } from "./supabase-client.js";

const forms = [...document.querySelectorAll("[data-form]")];
const tabs = [...document.querySelectorAll(".tab")];
const authTabs = document.getElementById("authTabs");
const message = document.getElementById("authMessage");

function showView(view) {
  forms.forEach(form => form.classList.toggle("hidden", form.dataset.form !== view));
  tabs.forEach(tab => tab.classList.toggle("active", tab.dataset.view === view));
  authTabs.classList.toggle("hidden", view === "forgot" || view === "reset");
  setMessage("");
}

function setMessage(text, type = "error") {
  message.textContent = text;
  message.classList.toggle("success", type === "success");
}

function setSubmitting(form, submitting) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = submitting;
}

document.addEventListener("click", event => {
  const passwordToggle = event.target.closest("[data-password-toggle]");

  if (passwordToggle) {
    const field = passwordToggle.closest(".password-field");
    const input = field?.querySelector("input");

    if (!input) {
      return;
    }

    const shouldShow = input.type === "password";
    input.type = shouldShow ? "text" : "password";
    passwordToggle.setAttribute("aria-label", shouldShow ? "Hide password" : "Show password");
    return;
  }

  const viewButton = event.target.closest("[data-view]");

  if (viewButton) {
    showView(viewButton.dataset.view);
  }
});

async function initializeAuth() {
  try {
    const supabase = await getSupabaseClient();
    const authRedirectUrl = await getAuthRedirectUrl();
    const recoveryLink = new URLSearchParams(window.location.hash.slice(1)).get("type") === "recovery";

    supabase.auth.onAuthStateChange(event => {
      if (event === "PASSWORD_RECOVERY") {
        showView("reset");
      }
    });

    if (recoveryLink) {
      showView("reset");
    } else {
      await redirectIfAuthenticated();
    }

    document.getElementById("loginForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      setSubmitting(form, true);
      setMessage("");

      const { error } = await supabase.auth.signInWithPassword({
        email: data.get("email").trim(),
        password: data.get("password")
      });

      setSubmitting(form, false);

      if (error) {
        return setMessage(error.message);
      }

      window.location.replace("/index.html");
    });

    document.getElementById("registerForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);

      if (data.get("password") !== data.get("confirmPassword")) {
        return setMessage("Passwords do not match.");
      }

      setSubmitting(form, true);
      setMessage("");

      const { data: result, error } = await supabase.auth.signUp({
        email: data.get("email").trim(),
        password: data.get("password"),
        options: {
          data: {
            name: data.get("name").trim()
          },
          emailRedirectTo: authRedirectUrl
        }
      });

      setSubmitting(form, false);

      if (error) {
        return setMessage(error.message);
      }

      if (result.session) {
        window.location.replace("/index.html");
      } else {
        form.reset();
        setMessage("Account created. Check your email to confirm your account.", "success");
      }
    });

    document.getElementById("forgotForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      setSubmitting(form, true);
      setMessage("");

      const { error } = await supabase.auth.resetPasswordForEmail(data.get("email").trim(), {
        redirectTo: authRedirectUrl
      });

      setSubmitting(form, false);

      if (error) {
        return setMessage(error.message);
      }

      form.reset();
      setMessage("If an account exists for that email, a reset link has been sent.", "success");
    });

    document.getElementById("resetForm").addEventListener("submit", async event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);

      if (data.get("password") !== data.get("confirmPassword")) {
        return setMessage("Passwords do not match.");
      }

      setSubmitting(form, true);
      setMessage("");

      const { error } = await supabase.auth.updateUser({
        password: data.get("password")
      });

      setSubmitting(form, false);

      if (error) {
        return setMessage(error.message);
      }

      setMessage("Password updated. Redirecting to NIRA…", "success");
      window.setTimeout(() => window.location.replace("/index.html"), 900);
    });
  } catch (error) {
    setMessage(error.message || "Authentication is temporarily unavailable.");
  }
}

initializeAuth();
