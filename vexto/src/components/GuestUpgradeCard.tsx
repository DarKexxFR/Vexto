/**
 * Shown to guests (anonymous accounts): turn the guest account into a full
 * one with email + password or Google, keeping trips, points and the forest.
 */
import { useState } from "react";
import { Text, TextInput, View } from "react-native";

import { Button } from "@/components/Button";
import { Card } from "@/components/Card";
import { Icon } from "@/components/Icon";
import { authErrorMessage, linkGuestWithProvider, upgradeGuestWithEmail } from "@/lib/auth";
import { haptic } from "@/lib/haptics";
import { colors } from "@/theme/colors";

const input = "h-12 min-w-0 rounded-xl border border-line bg-mineral px-3 text-base text-forest";

export function GuestUpgradeCard() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState<"email" | "google" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);

  const submit = async () => {
    setError(null);
    if (!/^\S+@\S+\.\S+$/.test(email.trim())) return setError("Adresse email invalide.");
    if (password.length < 6) return setError("Le mot de passe doit contenir au moins 6 caractères.");
    setLoading("email");
    try {
      await upgradeGuestWithEmail(email, password, name);
      haptic.success();
      setSent(true);
    } catch (e) {
      setError(authErrorMessage(e));
    } finally {
      setLoading(null);
    }
  };

  const google = async () => {
    setError(null);
    setLoading("google");
    try {
      await linkGuestWithProvider("google");
    } catch (e) {
      const msg = authErrorMessage(e);
      if (msg !== "Connexion annulée.") setError(msg);
    } finally {
      setLoading(null);
    }
  };

  return (
    <Card className="mb-4 border-amber bg-amber-soft">
      <View className="flex-row items-start gap-3">
        <View className="h-10 w-10 items-center justify-center rounded-xl bg-card">
          <Icon name="person-circle-outline" size={22} color={colors.amber} />
        </View>
        <View className="min-w-0 flex-1">
          <Text className="text-base font-bold text-forest">Vous êtes en mode invité</Text>
          <Text className="mt-0.5 text-sm text-forest">
            Vos trajets et vos points sont gardés sur cet appareil. Créez votre compte pour les retrouver partout et
            échanger vos récompenses : vous ne perdez rien.
          </Text>
        </View>
      </View>

      {sent ? (
        <View className="mt-3 flex-row items-center gap-2 rounded-xl bg-card p-3">
          <Icon name="mail-outline" size={18} color={colors.leaf} />
          <Text className="flex-1 text-sm text-forest">
            Presque fini ! Ouvrez l'email reçu sur {email.trim()} pour confirmer votre compte.
          </Text>
        </View>
      ) : open ? (
        <View className="mt-3 gap-2">
          <TextInput value={name} onChangeText={setName} placeholder="Votre prénom" placeholderTextColor={colors.faint}
            className={input} autoComplete="name" accessibilityLabel="Prénom" maxLength={40} />
          <TextInput value={email} onChangeText={setEmail} placeholder="Email" placeholderTextColor={colors.faint}
            className={input} autoCapitalize="none" keyboardType="email-address" autoComplete="email" accessibilityLabel="Email" />
          <TextInput value={password} onChangeText={setPassword} placeholder="Mot de passe (6 caractères min.)"
            placeholderTextColor={colors.faint} className={input} secureTextEntry autoComplete="new-password"
            accessibilityLabel="Mot de passe" onSubmitEditing={() => void submit()} />
          {error ? <Text className="text-sm text-danger">{error}</Text> : null}
          <Button label="Créer mon compte" icon="checkmark" onPress={() => void submit()} loading={loading === "email"} disabled={loading !== null} />
          <Button label="Continuer avec Google" icon="logo-google" variant="secondary" onPress={() => void google()}
            loading={loading === "google"} disabled={loading !== null} />
        </View>
      ) : (
        <View className="mt-3">
          <Button label="Créer mon compte" icon="person-add-outline" onPress={() => setOpen(true)} />
        </View>
      )}
    </Card>
  );
}
