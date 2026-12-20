import type { ReactNode } from 'react';
import { BrandWordmark } from './BrandWordmark.tsx';
import styles from './Card.module.css';

/** Centered single-column surface shared by every standalone page. */
export function Card({ title, subtitle, children, wide, bare, aside }: { title: string; subtitle?: string; children: ReactNode; wide?: boolean; bare?: boolean; aside?: ReactNode }) {
  return (
    <div className={[styles.page, bare && styles.bare, aside && styles.withAside].filter(Boolean).join(' ')}>
      <main className={wide ? `${styles.card} ${styles.wide}` : styles.card}>
        <div className={styles.brand}><BrandWordmark size={20} /></div>
        <h1 className={styles.title}>{title}</h1>
        {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
        {children}
      </main>
      {aside && <aside className={styles.aside}>{aside}</aside>}
    </div>
  );
}
