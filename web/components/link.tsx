'use client';

import NextForm from 'next/form';
import Next, { useLinkStatus } from 'next/link';
import type { ComponentProps } from 'react';
import { useFormStatus } from 'react-dom';

/**
 * A link within the dashboard. Every page there is made for its request, so fetching one ahead brings
 * nothing and costs a request for each link on the screen, each time the page is read again. A line along the
 * top says that the next page is coming instead.
 */
export const Link = ({ children, ...props }: ComponentProps<typeof Next>) => <Next prefetch={false} {...props}>{children}<Coming /></Next>;

/** A form whose answer is a page of the dashboard, such as a search: it comes as a link's does. */
export const Form = ({ children, ...props }: ComponentProps<typeof NextForm>) => <NextForm prefetch={false} {...props}>{children}<Asking /></NextForm>;

const Line = () => <i className="coming" aria-hidden="true" />;
const Coming = () => (useLinkStatus().pending ? <Line /> : null);
const Asking = () => (useFormStatus().pending ? <Line /> : null);
