import { createContext, useContext } from 'react';
import { projectTransport } from '../lib/projectTransport';

export const ProjectScopeContext = createContext(projectTransport.scope());
export const useProjectScope = () => useContext(ProjectScopeContext);
