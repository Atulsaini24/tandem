import { useEffect, useState } from "react";

/** Phone-sized screen (the board switches to its touch layout below this width). */
export const isPhone = (): boolean => typeof window !== "undefined" && window.innerWidth < 768;

/** Tracks whether we're on a phone-sized screen. */
export function usePhone(): boolean {
  const [phone, setPhone] = useState(isPhone);
  useEffect(() => {
    const on = (): void => setPhone(isPhone());
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return phone;
}
