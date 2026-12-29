'use client';

import Next, { useLinkStatus } from 'next/link';
import type { ComponentProps } from 'react';

/**
 * A link within the dashboard. Every page there is made for its request, so fetching one ahead brings
 * nothing and costs a request for each link on the screen, each time the page is read again. A line along the
 * top says that the next page is coming instead.
 */
export const Link = ({ children, ...props }: ComponentProps<typeof Next>) => <Next prefetch={false} {...props}>{children}<Coming /></Next>;

const Coming = () => (useLinkStatus().pending ? <i className="coming" aria-hidden="true" /> : null);
