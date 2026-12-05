import { cn } from "@/utils/styles/utils"

interface LoadingDotsProps {
  className?: string
  /**
   * Amplitude variant: `true` bounces each dot a full dot-height instead of
   * the built-in animate-bounce's 25% — for contexts (tight icon buttons)
   * where the small bounce is invisible at the rendered size.
   */
  strong?: boolean
}

export default function LoadingDots({ className, strong = false }: LoadingDotsProps) {
  return (
    <div className={cn("flex items-center justify-center gap-[3px]", className)}>
      {Array.from({ length: 3 }, (_, i) => (
        <div
          key={i}
          className={cn(
            "h-1.5 w-1 rounded-full bg-black dark:bg-white",
            strong ? "animate-loading-dots-lg" : "animate-bounce",
          )}
          style={{
            animationDelay: `${i * 0.2}s`,
          }}
        />
      ))}
    </div>
  )
}
