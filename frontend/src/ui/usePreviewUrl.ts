import { useEffect, useState } from 'react';

export function usePreviewUrl(preview?: Blob): string | undefined {
  const [resource, setResource] = useState<{ blob: Blob; url: string }>();
  useEffect(() => {
    if (!preview) {
      setResource(undefined);
      return;
    }
    const url = URL.createObjectURL(preview);
    setResource({ blob: preview, url });
    return () => URL.revokeObjectURL(url);
  }, [preview]);
  return resource?.blob === preview ? resource?.url : undefined;
}
