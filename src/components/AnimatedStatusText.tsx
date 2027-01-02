import { cn } from "@/lib/utils";

/** Status text whose letters pulse one after another while something is under way. */
export function AnimatedStatusText({ text, className }: { text: string; className?: string }) {
  let letters = 0;
  return (
    <span className={cn("relative font-medium text-foreground/80", className)}>
      <span className="sr-only">{text}</span>
      <span aria-hidden="true">
        {text.split(" ").map((word, wordIndex) => (
          <span key={wordIndex}>
            {wordIndex > 0 && " "}
            {/* Kept together, so that lines break between words and not between letters. */}
            <span className="inline-block">
              {Array.from(word).map((letter, index) => (
                <span
                  key={index}
                  className="inline-block animate-pulse motion-reduce:animate-none"
                  style={{ animationDelay: `${(letters++ + wordIndex) * 90}ms`, animationDuration: "1.15s" }}
                >
                  {letter}
                </span>
              ))}
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}
