import type { IconDefinition } from '@fortawesome/fontawesome-svg-core';
import { faPython, faJs, faReact } from '@fortawesome/free-brands-svg-icons';
import { faFileLines, faFile, faFileCode } from '@fortawesome/free-solid-svg-icons';
import mazeSolverSource from './components/MazeSolverModal.tsx?raw';
import pizzaGameSource from './components/PizzaGameModal.tsx?raw';
import droneModalSource from './components/DroneTrainerModal.tsx?raw';
import droneSimSource from './components/drone/sim.ts?raw';
import dronePpoSource from './components/drone/ppo.ts?raw';
import droneWorkerSource from './components/drone/trainer.worker.ts?raw';
import droneChartSource from './components/drone/LiveChart.tsx?raw';

export { faPython, faJs };

export const iconMap: Record<string, IconDefinition> = {
    python: faPython,
    js: faJs,
    javascript: faJs,
    markdown: faFileLines,
    md: faFileLines,
    text: faFile,
    txt: faFile,
    plaintext: faFile,
};

export interface ProjectFile {
    name: string;
    language: string;
    icon: IconDefinition;
    type: 'file';
    content: string;
}

export interface ProjectFolder {
    name: string;
    type: 'folder';
    children: (ProjectFile | ProjectFolder)[];
}

export interface Project {
    id: string;
    slug: string;
    title: string;
    description: string;
    files: (ProjectFile | ProjectFolder)[];
}

export interface ProjectSummary {
    id: string;
    slug: string;
    title: string;
    description: string;
}

// Front-end-only projects that don't live in the backend database.
// The Source Code tab shows the component file itself.

export const mazeSolverProject: Project = {
    id: 'maze-solver',
    slug: 'maze-solver',
    title: 'A* Maze Solver',
    description: 'Generate a random maze and watch an A* pathfinding bot solve it. Runs entirely in the browser.',
    files: [
        {
            name: 'MazeSolverModal.tsx',
            language: 'tsx',
            icon: faReact,
            type: 'file',
            content: mazeSolverSource,
        },
    ],
};

export const pizzaGameProject: Project = {
    id: 'pizza-rush',
    slug: 'pizza-rush',
    title: 'Pizza Rush',
    description: 'Customers order, you build the pizzas before they run out of patience. The shop gets busier the longer you last. Game idea by Ava.',
    files: [
        {
            name: 'PizzaGameModal.tsx',
            language: 'tsx',
            icon: faReact,
            type: 'file',
            content: pizzaGameSource,
        },
    ],
};

export const droneTrainerProject: Project = {
    id: 'drone-trainer',
    slug: 'drone-trainer',
    title: 'Drone Trainer (Live RL)',
    description: 'Watch a drone learn to fly from scratch. A neural network trains with PPO right in your browser, with no server. Drag obstacles around while it learns.',
    files: [
        { name: 'ppo.ts', language: 'typescript', icon: faFileCode, type: 'file', content: dronePpoSource },
        { name: 'sim.ts', language: 'typescript', icon: faFileCode, type: 'file', content: droneSimSource },
        { name: 'trainer.worker.ts', language: 'typescript', icon: faFileCode, type: 'file', content: droneWorkerSource },
        { name: 'DroneTrainerModal.tsx', language: 'tsx', icon: faReact, type: 'file', content: droneModalSource },
        { name: 'LiveChart.tsx', language: 'tsx', icon: faReact, type: 'file', content: droneChartSource },
    ],
};

// Every front-end-only project, in the order they appear after the backend ones.
export const localProjects: Project[] = [droneTrainerProject, mazeSolverProject, pizzaGameProject];
