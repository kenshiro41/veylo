import { ClientOnly, Link } from "@tanstack/react-router";
import { useState } from "react";
import { Brand } from "@/ui/brand.client";
import styles from "@/ui/not-found.module.css";
import buttonStyles from "@/ui/primitives/button.module.css";

function NotFoundContent({ dark = false }: { dark?: boolean }) {
  return (
    <main className={`${dark ? "app dark" : "app"} ${styles.page}`}>
      <div className={styles.content}>
        <Brand />
        <p className={styles.code}>404</p>
        <h1 className={styles.title}>ページが見つかりません</h1>
        <p className={styles.description}>
          URL が変更されたか、存在しないページにアクセスした可能性があります。
        </p>
        <Link to="/" className={`${buttonStyles.button} ${styles.home}`} data-variant="primary">
          ホームに戻る
        </Link>
      </div>
    </main>
  );
}

function ThemedNotFound() {
  const [dark] = useState(() => localStorage.getItem("veylo-theme") === "dark");
  return <NotFoundContent dark={dark} />;
}

export function NotFoundPage() {
  return (
    <ClientOnly fallback={<NotFoundContent />}>
      <ThemedNotFound />
    </ClientOnly>
  );
}
