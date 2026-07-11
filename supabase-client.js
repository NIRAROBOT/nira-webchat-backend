import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

let clientPromise;
let authConfigPromise;
let currentUserProfile = null;
let currentProfileUserId = null;

function getAuthConfig() {
  if (!authConfigPromise) {
    authConfigPromise = fetch("/auth-config")
      .then(async response => {
        const config = await response.json();

        if (!response.ok) {
          throw new Error(config.error || "Unable to load authentication settings.");
        }

        return config;
      });
  }

  return authConfigPromise;
}

export async function getAuthRedirectUrl() {
  const config = await getAuthConfig();
  return config.authRedirectUrl || `${window.location.origin}/auth.html`;
}

export function getSupabaseClient() {
  if (!clientPromise) {
    clientPromise = getAuthConfig()
      .then(config => {
        const supabaseUrl = config.supabaseUrl?.trim();
        const supabaseAnonKey = config.supabaseAnonKey?.trim();

        if (!supabaseUrl || !supabaseAnonKey) {
          throw new Error("Supabase authentication settings are incomplete.");
        }

        return createClient(supabaseUrl, supabaseAnonKey, {
          auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: true
          },
          global: {
            headers: {
              apikey: supabaseAnonKey
            }
          }
        });
      });
  }

  return clientPromise;
}

export async function getCurrentSession() {
  const supabase = await getSupabaseClient();
  const { data, error } = await supabase.auth.getSession();

  if (error) {
    throw error;
  }

  return data.session;
}

export async function getAccessToken() {
  const session = await getCurrentSession();
  return session?.access_token || null;
}

export async function loadCurrentUserProfile() {
  const supabase = await getSupabaseClient();
  const { data: userData, error: userError } = await supabase.auth.getUser();

  if (userError) {
    throw userError;
  }

  const user = userData.user;

  if (!user) {
    currentUserProfile = null;
    currentProfileUserId = null;
    return null;
  }

  if (currentProfileUserId === user.id) {
    return currentUserProfile;
  }

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();

  if (profileError) {
    throw profileError;
  }

  currentUserProfile = profile;
  currentProfileUserId = user.id;
  return currentUserProfile;
}

export function getCachedUserProfile() {
  return currentUserProfile;
}

export async function redirectIfAuthenticated() {
  const session = await getCurrentSession();

  if (session) {
    window.location.replace("/index.html");
  }
}

export async function requireAuthentication() {
  const session = await getCurrentSession();

  if (!session) {
    window.location.replace("/auth.html");
    return null;
  }

  try {
    await loadCurrentUserProfile();
  } catch (error) {
    console.error("Unable to load the current user profile:", error);
  }

  return session;
}

export async function logout() {
  const supabase = await getSupabaseClient();
  currentUserProfile = null;
  currentProfileUserId = null;
  await supabase.auth.signOut();
  window.location.replace("/auth.html");
}
